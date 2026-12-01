import Foundation
import LocalAuthentication
import Security

struct KeychainError: LocalizedError {
    let status: OSStatus
    var errorDescription: String? { "Couldn't save the token to the keychain." }
}

struct KeychainStore {
    let service: String

    static let hermes = KeychainStore(service: "dev.darkmg1.hermesfinance")
    /// The server token on a device with Face ID; "apiToken" holds it only where there is no Face ID hardware (and before v2.4).
    static let faceIDToken = "apiTokenFaceID"

    func read(_ account: String) -> String? { lookup(account).value }

    /// `context`, once past Face ID, opens an item that needs it without a second prompt.
    func lookup(_ account: String, context: LAContext? = nil) -> (value: String?, status: OSStatus) {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account,
            kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let context { query[kSecUseAuthenticationContext as String] = context }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return ((item as? Data).flatMap { String(data: $0, encoding: .utf8) }, status)
    }

    /// Readable only after Face ID with the faces enrolled now (no passcode fallback); a change to them makes it unreadable.
    func writeProtected(_ account: String, _ value: String) throws {
        delete(account)
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, nil) else {
            throw KeychainError(status: errSecParam)
        }
        let status = SecItemAdd([
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account,
            kSecValueData as String: Data(value.utf8), kSecAttrAccessControl as String: access,
        ] as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    // the app only reads the token in the foreground. Add-then-update (not delete-then-add) so a failed
    // re-save of an existing token under the new class can never lose it.
    func write(_ account: String, _ value: String) throws {
        let key: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        let attrs: [String: Any] = [
            kSecValueData as String: Data(value.utf8), kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        var status = SecItemAdd(key.merging(attrs) { $1 } as CFDictionary, nil)
        if status == errSecDuplicateItem { status = SecItemUpdate(key as CFDictionary, attrs as CFDictionary) }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    func delete(_ account: String) {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        SecItemDelete(query as CFDictionary)
    }
}
