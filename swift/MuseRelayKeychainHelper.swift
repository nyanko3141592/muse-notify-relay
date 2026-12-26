import CryptoKit
import Darwin
import Foundation
import Security

// Signed macOS Keychain credential helper & launcher for muse-notify-relay.
//
// Default storage:
//   macOS login Keychain with a self-only SecAccess ACL (persists across reinstalls,
//   service restarts, and Mac reboots).
//
// Resolution priority:
//   1. Optional env override: MUSE_RELAY_SDK_TOKEN (or MUSEGADGET_SDK_TOKEN) when explicitly set
//   2. Optional opt-in 0600 env file: MUSE_RELAY_ENV_FILE when explicitly configured
//   3. Default: macOS Keychain (local.muse-notify-relay.sdk-token)
//
// Safe migration guarantee:
//   If a legacy plaintext `sdk_token` file exists in stateDir while Keychain is unset,
//   it is imported into Keychain and verified via SecItemCopyMatching read-back BEFORE
//   the legacy plaintext file is removed. A plaintext file is NEVER deleted unless
//   Keychain persistence has been verified.
//
// Security properties:
// - NEVER outputs or logs the SDK token value (no dump/get/print command).
// - Passes the token to the fixed relative `.venv/bin/python` + `src/service.py` or `src/pair.py`
//   ONLY over a private anonymous pipe FD (--sdk-token-fd <fd>), and scrubs both
//   MUSE_RELAY_SDK_TOKEN and MUSEGADGET_SDK_TOKEN from the child environment before execv.

let DEFAULT_SERVICE = "local.muse-notify-relay.sdk-token"
let TEST_SERVICE_PREFIX = "local.muse-notify-relay.sdk-token.test."
let KEYCHAIN_ACCOUNT = "sdk-token"
let KEYCHAIN_LABEL = "Muse Notify Relay SDK Token"

struct ResolvedToken {
    let token: String?
    let source: String          // "keychain_fd" | "env" | "env_file" | "unset"
    let valid: Bool
    let problem: String?
    let envFilePath: String
    let envFileExists: Bool
    let keychainConfigured: Bool
    let keychainStatus: OSStatus
    let migratedFromPlaintext: Bool
}

func isValidServiceName(_ name: String) -> Bool {
    guard name.count >= 3 && name.count <= 128 else { return false }
    let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    return name.unicodeScalars.allSatisfy { allowed.contains($0) }
}

func activeServiceName() -> String {
    if let override = ProcessInfo.processInfo.environment["MUSE_KEYCHAIN_TEST_SERVICE"],
       override.hasPrefix(TEST_SERVICE_PREFIX),
       override.count > TEST_SERVICE_PREFIX.count,
       isValidServiceName(override) {
        return override
    }
    if let custom = ProcessInfo.processInfo.environment["MUSE_RELAY_KEYCHAIN_SERVICE"],
       isValidServiceName(custom) {
        return custom
    }
    return DEFAULT_SERVICE
}

func expandHomePath(_ raw: String) -> String {
    if raw == "~" {
        return FileManager.default.homeDirectoryForCurrentUser.path
    }
    if raw.hasPrefix("~/") {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return home + "/" + String(raw.dropFirst(2))
    }
    return raw
}

func activeStateDir() -> String {
    if let envDir = ProcessInfo.processInfo.environment["MUSEGADGET_STATE_DIR"], !envDir.isEmpty {
        return expandHomePath(envDir)
    }
    if let envDir = ProcessInfo.processInfo.environment["MUSE_RELAY_STATE_DIR"], !envDir.isEmpty {
        return expandHomePath(envDir)
    }
    return FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".muse-relay/state").path
}

func activeEnvFilePath() -> String {
    // Strictly opt-in: empty unless explicitly configured via MUSE_RELAY_ENV_FILE
    if let raw = ProcessInfo.processInfo.environment["MUSE_RELAY_ENV_FILE"] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "none" || trimmed == "disabled" {
            return ""
        }
        return expandHomePath(trimmed)
    }
    return ""
}

func isValidSdkToken(_ token: String) -> Bool {
    guard token.count == 48, token.hasPrefix("mgst_") else { return false }
    let body = token.dropFirst(5)
    let allowedBody = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
    let allowedLast = CharacterSet(charactersIn: "AEIMQUYcgkosw048")
    let first42 = body.dropLast(1)
    guard let lastScalar = body.unicodeScalars.last else { return false }
    guard allowedLast.contains(lastScalar) else { return false }
    for scalar in first42.unicodeScalars {
        if !allowedBody.contains(scalar) { return false }
    }
    return true
}

func tokenFingerprint(_ token: String) -> String {
    let digest = SHA256.hash(data: Data(token.utf8))
    let hexPrefix = digest.prefix(4).map { String(format: "%02x", $0) }.joined()
    return "\(token.count) chars, sha256 \(hexPrefix)"
}

func emitJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    }
}

func stripQuotes(_ s: String) -> String {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    if t.count >= 2 && ((t.hasPrefix("\"") && t.hasSuffix("\"")) || (t.hasPrefix("'") && t.hasSuffix("'"))) {
        return String(t.dropFirst().dropLast())
    }
    return t
}

func readTokenFromEnvFile(_ path: String) -> (token: String?, exists: Bool, error: String?) {
    if path.isEmpty {
        return (nil, false, nil)
    }
    var st = stat()
    if lstat(path, &st) != 0 {
        return (nil, false, nil)
    }
    if (st.st_mode & S_IFMT) != S_IFREG {
        return (nil, true, "env file must be a regular file (not symlink)")
    }
    if (st.st_mode & 0o077) != 0 {
        return (nil, true, "env file permissions are too open (require chmod 600)")
    }
    guard let content = try? String(contentsOfFile: path, encoding: .utf8) else {
        return (nil, true, "unable to read env file")
    }
    var primary: String? = nil
    var fallback: String? = nil
    for rawLine in content.components(separatedBy: .newlines) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty || line.hasPrefix("#") { continue }
        let cleaned = line.hasPrefix("export ") ? String(line.dropFirst(7)).trimmingCharacters(in: .whitespaces) : line
        guard let eqIdx = cleaned.firstIndex(of: "=") else { continue }
        let key = String(cleaned[..<eqIdx]).trimmingCharacters(in: .whitespaces)
        let val = stripQuotes(String(cleaned[cleaned.index(after: eqIdx)...]))
        if val.isEmpty { continue }
        if key == "MUSE_RELAY_SDK_TOKEN" {
            primary = val
        } else if key == "MUSEGADGET_SDK_TOKEN" {
            fallback = val
        }
    }
    return (primary ?? fallback, true, nil)
}

func readTokenFromKeychain(service: String) -> (token: String?, status: OSStatus) {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: KEYCHAIN_ACCOUNT,
        kSecReturnData as String: true,
        kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
        return (nil, status)
    }
    guard status == errSecSuccess,
          let data = item as? Data,
          let raw = String(data: data, encoding: .utf8) else {
        return (nil, status)
    }
    return (raw.trimmingCharacters(in: .whitespacesAndNewlines), errSecSuccess)
}

func deleteTokenFromKeychain(service: String) -> OSStatus {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: KEYCHAIN_ACCOUNT,
    ]
    return SecItemDelete(query as CFDictionary)
}

func storeTokenInKeychain(service: String, token: String) -> (ok: Bool, status: OSStatus, aclRestricted: Bool, verifiedReadBack: Bool, error: String?) {
    // Delete previous entry so the new SecAccess ACL applies cleanly.
    _ = deleteTokenFromKeychain(service: service)

    var trustedSelf: SecTrustedApplication?
    let appStatus = SecTrustedApplicationCreateFromPath(nil, &trustedSelf)
    var access: SecAccess?
    var aclRestricted = false

    if appStatus == errSecSuccess, let selfApp = trustedSelf {
        let accessStatus = SecAccessCreate(KEYCHAIN_LABEL as CFString, [selfApp] as CFArray, &access)
        if accessStatus == errSecSuccess, access != nil {
            aclRestricted = true
        }
    }

    var addQuery: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: KEYCHAIN_ACCOUNT,
        kSecAttrLabel as String: KEYCHAIN_LABEL,
        kSecValueData as String: Data(token.utf8),
    ]
    if let secAccess = access {
        addQuery[kSecAttrAccess as String] = secAccess
    }

    let status = SecItemAdd(addQuery as CFDictionary, nil)
    if status != errSecSuccess {
        let msg = (SecCopyErrorMessageString(status, nil) as String?) ?? "OSStatus \(status)"
        return (false, status, aclRestricted, false, msg)
    }

    // Verify immediate read-back from Keychain before caller ever deletes any legacy plaintext file.
    let (readBack, rbStatus) = readTokenFromKeychain(service: service)
    let verified = (rbStatus == errSecSuccess && readBack == token)
    if !verified {
        return (false, rbStatus, aclRestricted, false, "Keychain read-back verification failed (OSStatus \(rbStatus))")
    }
    return (true, errSecSuccess, aclRestricted, true, nil)
}

func legacyPlaintextTokenPath() -> String {
    return URL(fileURLWithPath: activeStateDir()).appendingPathComponent("sdk_token").path
}

func plaintextTokenFileExists() -> Bool {
    return FileManager.default.fileExists(atPath: legacyPlaintextTokenPath())
}

func purgePlaintextTokenFileIfPresent() -> Bool {
    let plainPath = legacyPlaintextTokenPath()
    if FileManager.default.fileExists(atPath: plainPath) {
        do {
            try FileManager.default.removeItem(atPath: plainPath)
            return true
        } catch {
            return false
        }
    }
    return false
}

/// Safely migrates a legacy plaintext `sdk_token` file into macOS Keychain.
/// NEVER deletes the plaintext file unless Keychain write AND read-back verification succeed.
func migrateLegacyPlaintextIfPresent(service: String) -> (migrated: Bool, token: String?, error: String?) {
    let plainPath = legacyPlaintextTokenPath()
    guard FileManager.default.fileExists(atPath: plainPath) else {
        return (false, nil, nil)
    }
    var st = stat()
    guard lstat(plainPath, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
        return (false, nil, "legacy sdk_token is not a regular file; skipping migration")
    }
    guard let raw = try? String(contentsOfFile: plainPath, encoding: .utf8) else {
        return (false, nil, "unable to read legacy sdk_token")
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard isValidSdkToken(trimmed) else {
        return (false, nil, "legacy sdk_token has invalid format; leaving untouched")
    }
    let res = storeTokenInKeychain(service: service, token: trimmed)
    guard res.ok && res.verifiedReadBack else {
        // NEVER delete plaintext when Keychain migration or verification failed!
        return (false, nil, "Keychain migration failed (\(res.error ?? "unknown")); kept legacy sdk_token intact")
    }
    _ = purgePlaintextTokenFileIfPresent()
    return (true, trimmed, nil)
}

func resolveSdkToken(service: String, allowAutoMigrate: Bool) -> ResolvedToken {
    let envFile = activeEnvFilePath()
    let env = ProcessInfo.processInfo.environment

    var (kcTok, kcStatus) = readTokenFromKeychain(service: service)
    var kcValid = (kcStatus == errSecSuccess && kcTok != nil && isValidSdkToken(kcTok!))
    var migrated = false
    var migrateErr: String? = nil

    // If Keychain is empty and a legacy plaintext sdk_token exists, safely migrate -> verify -> purge
    if allowAutoMigrate && !kcValid && plaintextTokenFileExists() {
        let m = migrateLegacyPlaintextIfPresent(service: service)
        if m.migrated, let mt = m.token {
            kcTok = mt
            kcStatus = errSecSuccess
            kcValid = true
            migrated = true
        } else if let merr = m.error {
            migrateErr = merr
        }
    }

    // 1. Optional environment variable override (MUSE_RELAY_SDK_TOKEN -> MUSEGADGET_SDK_TOKEN)
    let rawEnv = (env["MUSE_RELAY_SDK_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
        ?? (env["MUSEGADGET_SDK_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }

    let (fileTok, fileExists, fileErr) = readTokenFromEnvFile(envFile)

    if let t = rawEnv {
        if isValidSdkToken(t) {
            return ResolvedToken(
                token: t, source: "env", valid: true, problem: nil,
                envFilePath: envFile, envFileExists: fileExists,
                keychainConfigured: kcValid, keychainStatus: kcStatus,
                migratedFromPlaintext: migrated
            )
        }
        return ResolvedToken(
            token: nil, source: "env", valid: false,
            problem: "environment variable SDK token has invalid format (expected mgst_... 48 chars)",
            envFilePath: envFile, envFileExists: fileExists,
            keychainConfigured: kcValid, keychainStatus: kcStatus,
            migratedFromPlaintext: migrated
        )
    }

    // 2. Optional opt-in 0600 env file override (when MUSE_RELAY_ENV_FILE is set)
    if let err = fileErr {
        if kcValid, let k = kcTok {
            return ResolvedToken(
                token: k, source: "keychain_fd", valid: true, problem: "env_file_skipped: \(err)",
                envFilePath: envFile, envFileExists: fileExists,
                keychainConfigured: true, keychainStatus: kcStatus,
                migratedFromPlaintext: migrated
            )
        }
        return ResolvedToken(
            token: nil, source: "env_file", valid: false, problem: err,
            envFilePath: envFile, envFileExists: fileExists,
            keychainConfigured: kcValid, keychainStatus: kcStatus,
            migratedFromPlaintext: migrated
        )
    }
    if let ft = fileTok {
        if isValidSdkToken(ft) {
            return ResolvedToken(
                token: ft, source: "env_file", valid: true, problem: nil,
                envFilePath: envFile, envFileExists: fileExists,
                keychainConfigured: kcValid, keychainStatus: kcStatus,
                migratedFromPlaintext: migrated
            )
        }
        return ResolvedToken(
            token: nil, source: "env_file", valid: false,
            problem: "env file SDK token has invalid format (expected mgst_... 48 chars)",
            envFilePath: envFile, envFileExists: fileExists,
            keychainConfigured: kcValid, keychainStatus: kcStatus,
            migratedFromPlaintext: migrated
        )
    }

    // 3. Default: macOS Keychain (self-only ACL)
    if let k = kcTok, !k.isEmpty {
        if isValidSdkToken(k) {
            return ResolvedToken(
                token: k, source: "keychain_fd", valid: true, problem: nil,
                envFilePath: envFile, envFileExists: fileExists,
                keychainConfigured: true, keychainStatus: kcStatus,
                migratedFromPlaintext: migrated
            )
        }
        return ResolvedToken(
            token: nil, source: "keychain_fd", valid: false,
            problem: "Keychain SDK token has invalid format",
            envFilePath: envFile, envFileExists: fileExists,
            keychainConfigured: false, keychainStatus: kcStatus,
            migratedFromPlaintext: migrated
        )
    }

    let prob: String? = migrateErr ?? ((kcStatus != errSecItemNotFound && kcStatus != errSecSuccess)
        ? "Keychain read error (OSStatus \(kcStatus))"
        : nil)
    return ResolvedToken(
        token: nil, source: "unset", valid: false, problem: prob,
        envFilePath: envFile, envFileExists: fileExists,
        keychainConfigured: false, keychainStatus: kcStatus,
        migratedFromPlaintext: migrated
    )
}

func readTokenInteractively() -> String? {
    let ttyFd = open("/dev/tty", O_RDWR)
    if ttyFd < 0 {
        return nil
    }
    defer { close(ttyFd) }

    var oldTerm = termios()
    let hasTerm = tcgetattr(ttyFd, &oldTerm) == 0
    if hasTerm {
        var newTerm = oldTerm
        newTerm.c_lflag &= ~UInt(ECHO)
        tcsetattr(ttyFd, TCSANOW, &newTerm)
    }
    defer {
        if hasTerm {
            var restore = oldTerm
            tcsetattr(ttyFd, TCSANOW, &restore)
        }
        let nl = "\n"
        _ = nl.withCString { write(ttyFd, $0, 1) }
    }

    let prompt = "Enter Muse Gadget SDK token (mgst_..., hidden input): "
    _ = prompt.withCString { write(ttyFd, $0, strlen($0)) }

    var bytes = [UInt8]()
    var ch: UInt8 = 0
    while bytes.count < 256 {
        let n = read(ttyFd, &ch, 1)
        if n <= 0 { break }
        if ch == 10 || ch == 13 { break }
        bytes.append(ch)
    }
    return String(bytes: bytes, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
}

func readTokenFromStrictFile(_ path: String) -> (token: String?, error: String?) {
    var st = stat()
    if lstat(path, &st) != 0 {
        return (nil, "file not found: \(path)")
    }
    if (st.st_mode & S_IFMT) != S_IFREG {
        return (nil, "token source must be a regular file (not symlink)")
    }
    if (st.st_mode & 0o077) != 0 {
        return (nil, "token file permissions are too open (require chmod 600)")
    }
    guard let content = try? String(contentsOfFile: path, encoding: .utf8) else {
        return (nil, "unable to read file")
    }
    return (content.trimmingCharacters(in: .whitespacesAndNewlines), nil)
}

func projectRootFromBundle() -> URL {
    // Executable lives at <projectRoot>/build/MuseRelayKeychainHelper.app/Contents/MacOS/MuseRelayKeychainHelper
    let execPath = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    return execPath
        .deletingLastPathComponent() // MacOS
        .deletingLastPathComponent() // Contents
        .deletingLastPathComponent() // MuseRelayKeychainHelper.app
        .deletingLastPathComponent() // build
        .deletingLastPathComponent() // <projectRoot>
}

func verifyNotGroupOrWorldWritable(_ path: String) -> Bool {
    var st = stat()
    guard stat(path, &st) == 0 else { return false }
    return (st.st_mode & 0o022) == 0
}

func execPythonWithTokenPipe(scriptRelPath: String, extraArgs: [String], service: String) -> Never {
    let root = projectRootFromBundle()
    let pyPath = root.appendingPathComponent(".venv/bin/python").path
    let scriptPath = root.appendingPathComponent(scriptRelPath).path

    guard FileManager.default.isExecutableFile(atPath: pyPath) else {
        fputs("MuseRelayKeychainHelper: python venv missing at \(pyPath). Run: npm run setup:venv\n", stderr)
        exit(127)
    }
    guard FileManager.default.fileExists(atPath: scriptPath) else {
        fputs("MuseRelayKeychainHelper: target script missing at \(scriptPath)\n", stderr)
        exit(127)
    }
    guard verifyNotGroupOrWorldWritable(scriptPath) else {
        fputs("MuseRelayKeychainHelper: refusing to launch group/world-writable script \(scriptPath)\n", stderr)
        exit(126)
    }

    let resolved = resolveSdkToken(service: service, allowAutoMigrate: true)

    // Scrub token env vars before execv so child processes never inherit raw tokens.
    unsetenv("MUSEGADGET_SDK_TOKEN")
    unsetenv("MUSE_RELAY_SDK_TOKEN")
    setenv("MUSE_RELAY_TOKEN_SOURCE", resolved.source, 1)
    if let prob = resolved.problem, !prob.isEmpty {
        setenv("MUSE_RELAY_TOKEN_PROBLEM", prob, 1)
    } else {
        unsetenv("MUSE_RELAY_TOKEN_PROBLEM")
    }

    var argvStrings = [pyPath, scriptPath]

    if let token = resolved.token, resolved.valid {
        var fds: [Int32] = [0, 0]
        guard pipe(&fds) == 0 else {
            fputs("MuseRelayKeychainHelper: pipe() failed\n", stderr)
            exit(1)
        }
        let readFd = fds[0]
        let writeFd = fds[1]

        _ = fcntl(writeFd, F_SETFD, FD_CLOEXEC)
        let readFlags = fcntl(readFd, F_GETFD)
        if readFlags >= 0 {
            _ = fcntl(readFd, F_SETFD, readFlags & ~FD_CLOEXEC)
        }

        let payload = Data((token + "\n").utf8)
        payload.withUnsafeBytes { rawBuf in
            if let ptr = rawBuf.baseAddress {
                var written = 0
                while written < payload.count {
                    let n = write(writeFd, ptr.advanced(by: written), payload.count - written)
                    if n <= 0 { break }
                    written += n
                }
            }
        }
        close(writeFd)
        argvStrings.append(contentsOf: ["--sdk-token-fd", "\(readFd)"])
    } else if let prob = resolved.problem {
        fputs("MuseRelayKeychainHelper: token warning (\(prob)); continuing without token\n", stderr)
    }

    argvStrings.append(contentsOf: extraArgs)

    let cArgs: [UnsafeMutablePointer<CChar>?] = argvStrings.map { strdup($0) } + [nil]
    execv(pyPath, cArgs)
    fputs("MuseRelayKeychainHelper: execv failed (errno=\(errno))\n", stderr)
    exit(126)
}

func filterPairArgs(_ rawArgs: [String]) -> ([String], String?) {
    var out: [String] = []
    var i = 0
    while i < rawArgs.count {
        let a = rawArgs[i]
        switch a {
        case "--force", "--probe-only", "--json", "--verbose":
            out.append(a)
            i += 1
        case "--timeout", "--tcc-wait":
            guard i + 1 < rawArgs.count else {
                return ([], "missing value for \(a)")
            }
            let val = rawArgs[i + 1]
            guard Double(val) != nil else {
                return ([], "invalid numeric value for \(a)")
            }
            out.append(a)
            out.append(val)
            i += 2
        default:
            return ([], "unsupported exec-pair argument: \(a)")
        }
    }
    return (out, nil)
}

func usage() {
    fputs("""
    MuseRelayKeychainHelper — Signed macOS Keychain credential helper for muse-notify-relay

    Default storage: macOS Keychain (self-only SecAccess ACL).
    Optional override: MUSE_RELAY_SDK_TOKEN / MUSEGADGET_SDK_TOKEN env var, or MUSE_RELAY_ENV_FILE (0600).

    Commands:
      status [--json]                     Check active token source & validity (never prints value)
      store [--from-stdin | --from-file <0600-file>] [--json]
                                          Store SDK token in macOS Keychain (verifies read-back before removing legacy plaintext)
      migrate-plaintext [--json]          Safely migrate legacy stateDir/sdk_token into Keychain, then remove plaintext
      delete [--json]                     Remove SDK token from macOS Keychain
      exec-service                        Launch muse-notify-relay resident service with private pipe FD
      exec-pair [--force] [--timeout N] [--probe-only] [--json]
                                          Launch macOS BLE pairing with private pipe FD
    """, stderr)
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else {
    usage()
    exit(2)
}

let service = activeServiceName()
let rest = Array(args.dropFirst())
let asJson = rest.contains("--json")

switch cmd {
case "status":
    let res = resolveSdkToken(service: service, allowAutoMigrate: false)
    let fp = (res.valid && res.token != nil) ? tokenFingerprint(res.token!) : "none"
    let plainPresent = plaintextTokenFileExists()
    var obj: [String: Any] = [
        "ok": true,
        "service": service,
        "source": res.source,
        "hasSdkToken": res.valid,
        "itemExists": res.token != nil,
        "validFormat": res.valid,
        "fingerprint": fp,
        "envFilePath": res.envFilePath,
        "envFileExists": res.envFileExists,
        "keychainConfigured": res.keychainConfigured,
        "plaintextFilePresent": plainPresent,
        "keychainStatus": Int(res.keychainStatus),
    ]
    if let prob = res.problem {
        obj["problem"] = prob
    }
    if asJson {
        emitJson(obj)
    } else {
        print("SDK Token : \(res.valid ? "configured (\(fp), source=\(res.source))" : "unset") [keychain=\(service)]")
        if !res.envFilePath.isEmpty {
            print("Env File  : \(res.envFilePath) (\(res.envFileExists ? "exists" : "absent"))")
        }
        if let prob = res.problem {
            print("Warning   : \(prob)")
        }
        if plainPresent {
            print("Notice    : legacy plaintext sdk_token exists; run `muse-relay token --migrate` (or start the service) to safely migrate to Keychain.")
        }
    }
    exit(0)

case "migrate-plaintext":
    let m = migrateLegacyPlaintextIfPresent(service: service)
    if m.migrated, let tok = m.token {
        let out: [String: Any] = [
            "ok": true,
            "migrated": true,
            "service": service,
            "fingerprint": tokenFingerprint(tok),
            "plaintextPurged": !plaintextTokenFileExists(),
        ]
        if asJson { emitJson(out) } else { print("Migrated legacy plaintext sdk_token into macOS Keychain (\(tokenFingerprint(tok))) and removed plaintext file.") }
        exit(0)
    }
    if let err = m.error {
        let out: [String: Any] = ["ok": false, "migrated": false, "error": err]
        if asJson { emitJson(out) } else { fputs("Migration failed: \(err)\n", stderr) }
        exit(1)
    }
    let out: [String: Any] = ["ok": true, "migrated": false, "reason": "no_legacy_plaintext_file"]
    if asJson { emitJson(out) } else { print("No legacy plaintext sdk_token file found.") }
    exit(0)

case "store":
    var token: String? = nil
    if let idx = rest.firstIndex(of: "--from-file") {
        guard idx + 1 < rest.count else {
            fputs("Error: --from-file requires a path\n", stderr)
            exit(2)
        }
        let (t, err) = readTokenFromStrictFile(rest[idx + 1])
        if let err = err {
            fputs("Error: \(err)\n", stderr)
            exit(2)
        }
        token = t
    } else if rest.contains("--from-stdin") || isatty(STDIN_FILENO) == 0 {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
        token = readTokenInteractively()
    }

    guard let rawToken = token, isValidSdkToken(rawToken) else {
        fputs("Error: invalid SDK token format (expected mgst_... 48 chars from gadgets.muse.ai/settings/sdk-tokens).\n", stderr)
        exit(2)
    }

    let res = storeTokenInKeychain(service: service, token: rawToken)
    guard res.ok && res.verifiedReadBack else {
        fputs("Error: failed to store & verify token in macOS Keychain: \(res.error ?? "unknown")\n", stderr)
        exit(1)
    }

    // Only purge legacy plaintext file AFTER Keychain read-back verification succeeded
    let purged = purgePlaintextTokenFileIfPresent()
    let out: [String: Any] = [
        "ok": true,
        "service": service,
        "source": "keychain_fd",
        "aclRestrictedToSelf": res.aclRestricted,
        "verifiedReadBack": res.verifiedReadBack,
        "fingerprint": tokenFingerprint(rawToken),
        "plaintextPurged": purged,
    ]
    if asJson {
        emitJson(out)
    } else {
        print("Stored SDK token in macOS Keychain (service=\(service), aclSelfOnly=\(res.aclRestricted), verified=true, fingerprint=\(tokenFingerprint(rawToken))).")
        if purged {
            print("Removed legacy plaintext sdk_token file after verifying Keychain persistence.")
        }
    }
    exit(0)

case "delete":
    let st = deleteTokenFromKeychain(service: service)
    let ok = (st == errSecSuccess || st == errSecItemNotFound)
    if asJson {
        emitJson([
            "ok": ok,
            "service": service,
            "deleted": st == errSecSuccess,
            "status": Int(st),
        ])
    } else {
        print(st == errSecSuccess ? "Deleted SDK token from macOS Keychain (service=\(service))." : "No SDK token found in Keychain (service=\(service)).")
    }
    exit(ok ? 0 : 1)

case "exec-service":
    execPythonWithTokenPipe(scriptRelPath: "src/service.py", extraArgs: [], service: service)

case "exec-pair":
    let (filtered, err) = filterPairArgs(rest)
    if let err = err {
        fputs("Error: \(err)\n", stderr)
        exit(2)
    }
    execPythonWithTokenPipe(scriptRelPath: "src/pair.py", extraArgs: filtered, service: service)

case "-h", "--help", "help":
    usage()
    exit(0)

default:
    fputs("Error: unknown command '\(cmd)'\n", stderr)
    usage()
    exit(2)
}
