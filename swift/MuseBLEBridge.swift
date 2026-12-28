import AppKit
import CoreBluetooth
import Darwin
import Foundation

// Swift CoreBluetooth GATT Peripheral bridge for Muse Gadget SDK pairing on macOS.
// Implements the exact 3 GATT UUIDs from meta/muse-gadget-sdk (linux/src/musegadget/ble_server.py)
// and bridges RX writes / TX notifications over either stdin/stdout NDJSON or a Unix socket (--ipc-sock)
// so macOS LaunchServices (`open -n -a MuseBLEPair.app`) can display the Bluetooth TCC prompt reliably.

let kServiceUUID = CBUUID(string: "7fdd3d1c-38ea-46cf-8b46-314ecf5f240c")
let kRxUUID      = CBUUID(string: "4d593029-28a2-4a6e-a1f0-3c2d5e8f9b01")
let kTxUUID      = CBUUID(string: "d75dc4ca-7b2b-4e9c-8f0a-1d2e3f4a5b6c")

final class JsonEmitter {
    private let lock = NSLock()
    private let fd: Int32
    init(fd: Int32 = STDOUT_FILENO) {
        self.fd = fd
    }
    func emit(_ dict: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              let line = String(data: data, encoding: .utf8) else { return }
        let out = Data((line + "\n").utf8)
        out.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var remaining = out.count
            var offset = 0
            while remaining > 0 {
                let n = Darwin.write(self.fd, base.advanced(by: offset), remaining)
                if n <= 0 { break }
                offset += n
                remaining -= n
            }
        }
    }
}

func connectUnixSocket(path: String) -> Int32 {
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    if fd < 0 { return -1 }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(path.utf8)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
    if pathBytes.count > maxLen {
        Darwin.close(fd)
        return -1
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { buf in
        buf.initializeMemory(as: UInt8.self, repeating: 0)
        for (i, b) in pathBytes.enumerated() {
            buf[i] = b
        }
    }
    let res = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
            Darwin.connect(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    if res != 0 {
        Darwin.close(fd)
        return -1
    }
    return fd
}

struct PendingNotification {
    let seq: Int
    let data: Data
}

final class MuseBLEPeripheral: NSObject, CBPeripheralManagerDelegate, NSApplicationDelegate {
    private let localName: String
    private let emitter: JsonEmitter
    private let inputFd: Int32
    private let bleQueue = DispatchQueue(label: "local.muse-notify-relay.ble")
    private var manager: CBPeripheralManager?
    private var txChar: CBMutableCharacteristic!
    private var rxChar: CBMutableCharacteristic!
    private var pairingActivity: NSObjectProtocol?
    private var observedCentral: UUID?
    private var subscribedCentral: CBCentral?
    private var pendingNotifications: [PendingNotification] = []
    private var stopping = false

    init(localName: String, ipcFd: Int32) {
        self.localName = localName
        if ipcFd >= 0 {
            self.emitter = JsonEmitter(fd: ipcFd)
            self.inputFd = ipcFd
        } else {
            self.emitter = JsonEmitter(fd: STDOUT_FILENO)
            self.inputFd = STDIN_FILENO
        }
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        pairingActivity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiated, reason: "Waiting for Muse BLE pairing"
        )
        let authStr: String
        switch CBManager.authorization {
        case .allowedAlways: authStr = "allowed_always"
        case .denied: authStr = "denied"
        case .restricted: authStr = "restricted"
        case .notDetermined: authStr = "not_determined"
        @unknown default: authStr = "unknown"
        }
        emitter.emit(["type": "init", "authorization": authStr, "local_name": localName])
        self.manager = CBPeripheralManager(delegate: self, queue: bleQueue, options: [
            CBPeripheralManagerOptionShowPowerAlertKey: true
        ])
    }

    func startCommandReader() {
        let fd = self.inputFd
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var buf = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            while true {
                let n = Darwin.read(fd, &chunk, chunk.count)
                if n <= 0 { break }
                buf.append(contentsOf: chunk[0..<n])
                while let nl = buf.firstIndex(of: 0x0A) {
                    let lineData = buf.subdata(in: 0..<nl)
                    buf.removeSubrange(0...nl)
                    guard let line = String(data: lineData, encoding: .utf8) else { continue }
                    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty { continue }
                    guard let data = trimmed.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let cmd = obj["cmd"] as? String else {
                        self?.emitter.emit(["type": "error", "message": "invalid_command_json"])
                        continue
                    }
                    self?.bleQueue.async {
                        self?.handleCommand(cmd, obj: obj)
                    }
                }
            }
            self?.bleQueue.async {
                self?.shutdown(code: 0)
            }
        }
    }

    private func handleCommand(_ cmd: String, obj: [String: Any]) {
        switch cmd {
        case "notify":
            let seq = (obj["seq"] as? Int) ?? 0
            guard let b64 = obj["data_b64"] as? String,
                  let payload = Data(base64Encoded: b64) else {
                emitter.emit(["type": "notify_ack", "seq": seq, "ok": false, "error": "invalid_base64"])
                return
            }
            pendingNotifications.append(PendingNotification(seq: seq, data: payload))
            flushNotifications()

        case "disconnect":
            let delay = (obj["delay"] as? Double) ?? 0.3
            bleQueue.asyncAfter(deadline: .now() + max(0.0, delay)) { [weak self] in
                guard let self = self, !self.stopping else { return }
                // Reset the SDK session only. The link and TX subscription can persist.
                self.pendingNotifications.removeAll()
                self.emitter.emit(["type": "disconnected", "reason": "requested"])
            }

        case "stop":
            shutdown(code: 0)

        default:
            emitter.emit(["type": "error", "message": "unknown_cmd:\(cmd)"])
        }
    }

    private func flushNotifications() {
        guard !pendingNotifications.isEmpty else { return }
        guard let tx = txChar else { return }
        guard let central = subscribedCentral else {
            // No subscriber yet; acknowledge dropped to avoid deadlocking Python worker
            while !pendingNotifications.isEmpty {
                let item = pendingNotifications.removeFirst()
                emitter.emit(["type": "notify_ack", "seq": item.seq, "ok": false, "error": "no_subscriber"])
            }
            return
        }
        guard let manager = self.manager else { return }
        while !pendingNotifications.isEmpty {
            let next = pendingNotifications[0]
            let sent = manager.updateValue(next.data, for: tx, onSubscribedCentrals: [central])
            if sent {
                pendingNotifications.removeFirst()
                emitter.emit(["type": "notify_ack", "seq": next.seq, "ok": true])
            } else {
                // CoreBluetooth TX queue full; wait for peripheralManagerIsReady(toUpdateSubscribers:)
                return
            }
        }
    }

    private func setupServiceAndAdvertise(_ manager: CBPeripheralManager) {
        manager.removeAllServices()
        rxChar = CBMutableCharacteristic(
            type: kRxUUID,
            properties: [.write, .writeWithoutResponse],
            value: nil,
            permissions: [.writeable]
        )
        txChar = CBMutableCharacteristic(
            type: kTxUUID,
            properties: [.read, .notify],
            value: nil,
            permissions: [.readable]
        )
        let service = CBMutableService(type: kServiceUUID, primary: true)
        service.characteristics = [rxChar, txChar]
        manager.add(service)
    }

    private func startAdvertising() {
        guard !stopping, let manager = self.manager, manager.state == .poweredOn else { return }
        // Note: Apple CoreBluetooth only permits LocalName and ServiceUUIDs in peripheral advertisements
        // (CBAdvertisementDataManufacturerDataKey is disallowed on macOS/iOS).
        manager.startAdvertising([
            CBAdvertisementDataLocalNameKey: localName,
            CBAdvertisementDataServiceUUIDsKey: [kServiceUUID],
        ])
    }

    func shutdown(code: Int32) {
        if stopping { return }
        stopping = true
        if let activity = pairingActivity {
            ProcessInfo.processInfo.endActivity(activity)
            pairingActivity = nil
        }
        if let manager = self.manager, manager.state == .poweredOn {
            manager.stopAdvertising()
            manager.removeAllServices()
        }
        emitter.emit(["type": "stopped"])
        DispatchQueue.main.async {
            NSApp.terminate(nil)
            exit(code)
        }
    }

    // MARK: - CBPeripheralManagerDelegate

    func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        observedCentral = nil
        subscribedCentral = nil
        pendingNotifications.removeAll()
        let stateName: String
        switch peripheral.state {
        case .poweredOn:
            stateName = "powered_on"
            emitter.emit(["type": "state", "state": stateName])
            setupServiceAndAdvertise(peripheral)
            return
        case .poweredOff:
            stateName = "powered_off"
        case .unauthorized:
            stateName = "unauthorized"
        case .unsupported:
            stateName = "unsupported"
        case .resetting:
            stateName = "resetting"
        case .unknown:
            stateName = "unknown"
        @unknown default:
            stateName = "unknown"
        }
        emitter.emit(["type": "state", "state": stateName])
        if peripheral.state == .poweredOff || peripheral.state == .unauthorized || peripheral.state == .unsupported {
            emitter.emit([
                "type": "unavailable",
                "state": stateName,
                "message": "macOS Bluetooth state is \(stateName). Enable Bluetooth and grant permission in System Settings > Privacy & Security > Bluetooth."
            ])
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
        if let err = error {
            emitter.emit(["type": "error", "message": "didAddService failed: \(err.localizedDescription)"])
            return
        }
        emitter.emit(["type": "service_ready", "service_uuid": service.uuid.uuidString.lowercased()])
        startAdvertising()
    }

    func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) {
        if let err = error {
            emitter.emit(["type": "error", "message": "startAdvertising failed: \(err.localizedDescription)"])
            return
        }
        emitter.emit([
            "type": "advertising",
            "local_name": localName,
            "service_uuid": kServiceUUID.uuidString.lowercased(),
            "rx_uuid": kRxUUID.uuidString.lowercased(),
            "tx_uuid": kTxUUID.uuidString.lowercased(),
            "manufacturer_data_supported": false
        ])
    }

    // Peripheral mode exposes first GATT activity, not a link-up callback.
    private func observeCentral(_ central: CBCentral, via event: String) {
        guard observedCentral != central.identifier else { return }
        observedCentral = central.identifier
        emitter.emit(["type": "connected", "central_id": central.identifier.uuidString, "via": event])
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didSubscribeTo characteristic: CBCharacteristic) {
        observeCentral(central, via: "subscribe")
        subscribedCentral = central
        let mtu = max(23, central.maximumUpdateValueLength + 3)
        emitter.emit([
            "type": "subscribed",
            "central_id": central.identifier.uuidString,
            "mtu": mtu,
            "max_notify_bytes": central.maximumUpdateValueLength
        ])
        flushNotifications()
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
        if observedCentral == central.identifier { observedCentral = nil }
        if subscribedCentral?.identifier == central.identifier {
            subscribedCentral = nil
        }
        pendingNotifications.removeAll()
        emitter.emit([
            "type": "disconnected",
            "central_id": central.identifier.uuidString,
            "reason": "unsubscribed"
        ])
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveRead request: CBATTRequest) {
        observeCentral(request.central, via: "read")
        if request.characteristic.uuid == kTxUUID {
            request.value = Data()
            peripheral.respond(to: request, withResult: .success)
        } else {
            peripheral.respond(to: request, withResult: .attributeNotFound)
        }
    }

    func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        guard let first = requests.first else { return }
        let central = first.central
        observeCentral(central, via: "write")
        // Validate the entire ATT batch before delivering any packets to the SDK.
        var writes: [Data] = []
        var result: CBATTError.Code = .success
        for request in requests {
            guard request.characteristic.uuid == kRxUUID else {
                result = .attributeNotFound
                break
            }
            guard request.central.identifier == central.identifier,
                  subscribedCentral == nil || subscribedCentral?.identifier == central.identifier else {
                result = .writeNotPermitted
                break
            }
            let value = request.value ?? Data()
            if request.offset == 0 {
                writes.append(value)
            } else if request.offset == writes.last?.count {
                writes[writes.count - 1].append(value)
            } else {
                result = .invalidOffset
                break
            }
        }
        peripheral.respond(to: first, withResult: result)
        guard result == .success else {
            emitter.emit(["type": "error", "message": "GATT write rejected (ATT \(result.rawValue))"])
            return
        }
        for value in writes {
            emitter.emit([
                "type": "write",
                "central_id": central.identifier.uuidString,
                "mtu": max(23, central.maximumUpdateValueLength + 3),
                "bytes": value.count,
                "data_b64": value.base64EncodedString()
            ])
        }
    }

    func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
        flushNotifications()
    }
}

// Parse CLI args
var localName = "MuseGadget000000"
var timeoutSec: Double = 0
var ipcSockPath: String? = nil
let args = CommandLine.arguments
var idx = 1
while idx < args.count {
    if args[idx] == "--name", idx + 1 < args.count {
        localName = args[idx + 1]
        idx += 2
    } else if args[idx] == "--timeout", idx + 1 < args.count {
        timeoutSec = Double(args[idx + 1]) ?? 0
        idx += 2
    } else if args[idx] == "--ipc-sock", idx + 1 < args.count {
        ipcSockPath = args[idx + 1]
        idx += 2
    } else {
        idx += 1
    }
}

var ipcFd: Int32 = -1
if let path = ipcSockPath {
    ipcFd = connectUnixSocket(path: path)
    if ipcFd < 0 {
        fputs("Failed to connect to IPC socket: \(path)\n", stderr)
        exit(2)
    }
}

// Run as accessory AppKit app so macOS Bluetooth TCC prompt works properly
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let peripheral = MuseBLEPeripheral(localName: localName, ipcFd: ipcFd)
app.delegate = peripheral
peripheral.startCommandReader()

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSrc.setEventHandler { peripheral.shutdown(code: 0) }
sigIntSrc.resume()
let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSrc.setEventHandler { peripheral.shutdown(code: 0) }
sigTermSrc.resume()

if timeoutSec > 0 {
    DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSec) {
        peripheral.shutdown(code: 0)
    }
}

app.run()
