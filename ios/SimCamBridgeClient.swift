import Foundation

public struct SessionInfo: Codable {
    public let sessionId: String
    public let senderUrl: String
    public let receiverWsUrl: String
    public let qrUrl: String
    public let expiresAt: String
}

public struct PhotoResult: Codable {
    public let imageData: Data
    public let format: String
    public let width: Int
    public let height: Int
    public let orientation: String
    public let capturedAt: String
    public let cameraFacing: String

    enum CodingKeys: String, CodingKey {
        case imageData
        case format
        case width
        case height
        case orientation
        case capturedAt
        case cameraFacing
        case dataBase64
        case type
    }

    public init(imageData: Data, format: String, width: Int, height: Int, orientation: String, capturedAt: String, cameraFacing: String) {
        self.imageData = imageData
        self.format = format
        self.width = width
        self.height = height
        self.orientation = orientation
        self.capturedAt = capturedAt
        self.cameraFacing = cameraFacing
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let base64 = try container.decode(String.self, forKey: .dataBase64)
        guard let decoded = Data(base64Encoded: base64) else {
            throw BridgeError.invalidPayload("Invalid base64 photo payload")
        }

        self.imageData = decoded
        self.format = try container.decode(String.self, forKey: .format)
        self.width = try container.decode(Int.self, forKey: .width)
        self.height = try container.decode(Int.self, forKey: .height)
        self.orientation = try container.decode(String.self, forKey: .orientation)
        self.capturedAt = try container.decode(String.self, forKey: .capturedAt)
        self.cameraFacing = try container.decode(String.self, forKey: .cameraFacing)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(imageData.base64EncodedString(), forKey: .dataBase64)
        try container.encode(format, forKey: .format)
        try container.encode(width, forKey: .width)
        try container.encode(height, forKey: .height)
        try container.encode(orientation, forKey: .orientation)
        try container.encode(capturedAt, forKey: .capturedAt)
        try container.encode(cameraFacing, forKey: .cameraFacing)
    }
}

public enum BridgeError: Error {
    case invalidURL
    case invalidPayload(String)
    case timeout
    case wsClosed
}

private struct CreateSessionRequest: Encodable {
    let client: String
    let purpose: String
    let ttlSeconds: Int
}

private struct WsMessage: Decodable {
    let type: String
    let code: String?
    let message: String?
}

public actor SimCamBridgeClient {
    private let baseURL: URL
    private let session: URLSession

    public init(bridgeBaseUrl: String, session: URLSession = .shared) throws {
        let normalized = bridgeBaseUrl.hasSuffix("/") ? bridgeBaseUrl : "\(bridgeBaseUrl)/"
        guard let url = URL(string: normalized) else {
            throw BridgeError.invalidURL
        }
        self.baseURL = url
        self.session = session
    }

    public func startSession(ttlSeconds: Int = 600) async throws -> SessionInfo {
        guard let endpoint = URL(string: "api/sessions", relativeTo: baseURL) else {
            throw BridgeError.invalidURL
        }
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(CreateSessionRequest(client: "ios", purpose: "photo", ttlSeconds: ttlSeconds))

        let (data, _) = try await session.data(for: request)
        return try JSONDecoder().decode(SessionInfo.self, from: data)
    }

    public func waitForPhoto(sessionInfo: SessionInfo, timeoutMs: Int = 60_000) async throws -> PhotoResult {
        guard let wsUrl = URL(string: sessionInfo.receiverWsUrl) else {
            throw BridgeError.invalidURL
        }

        let ws = session.webSocketTask(with: wsUrl)
        ws.resume()
        defer { ws.cancel(with: .normalClosure, reason: nil) }

        while true {
            let message = try await receiveWithTimeout(ws: ws, timeoutMs: timeoutMs)
            switch message {
            case .string(let text):
                let data = Data(text.utf8)
                if let photo = try? JSONDecoder().decode(PhotoResult.self, from: data) {
                    return photo
                }

                if let wsMessage = try? JSONDecoder().decode(WsMessage.self, from: data), wsMessage.type == "error" {
                    throw BridgeError.invalidPayload(wsMessage.message ?? "Bridge returned error")
                }

            case .data(let binaryData):
                if let photo = try? JSONDecoder().decode(PhotoResult.self, from: binaryData) {
                    return photo
                }
            @unknown default:
                throw BridgeError.wsClosed
            }
        }
    }

    public func cancel(sessionInfo: SessionInfo) async {
        guard let endpoint = URL(string: "api/sessions/\(sessionInfo.sessionId)/cancel", relativeTo: baseURL) else {
            return
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        _ = try? await session.data(for: request)
    }

    public func startSessionAndWaitForPhoto(ttlSeconds: Int = 600, timeoutMs: Int = 60_000) async throws -> (session: SessionInfo, photo: PhotoResult) {
        let info = try await startSession(ttlSeconds: ttlSeconds)
        let photo = try await waitForPhoto(sessionInfo: info, timeoutMs: timeoutMs)
        return (info, photo)
    }

    private func receiveWithTimeout(ws: URLSessionWebSocketTask, timeoutMs: Int) async throws -> URLSessionWebSocketTask.Message {
        try await withThrowingTaskGroup(of: URLSessionWebSocketTask.Message.self) { group in
            group.addTask {
                try await ws.receive()
            }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeoutMs) * 1_000_000)
                throw BridgeError.timeout
            }

            guard let first = try await group.next() else {
                throw BridgeError.wsClosed
            }

            group.cancelAll()
            return first
        }
    }
}
