import ExpoModulesCore
import Foundation
import Security
import UIKit

/// End-to-end encrypted cross-device backup store backed by Apple iCloud Keychain
/// (`kSecAttrSynchronizable = true`). Survives app deletion/reinstall and syncs
/// automatically between the user's iPhone and iPad using the app's existing
/// `keychain-access-groups` entitlement without requiring extra portal setup.
enum T3ICloudBackupStore {
  private static let service = "com.frameflowtech.t4code.icloud-backup"
  private static let compressedPrefix = Data("t4z1:".utf8)

  static func status() -> [String: Any] {
    let signedIn = FileManager.default.ubiquityIdentityToken != nil
    return [
      "available": true,
      "icloudSignedIn": signedIn,
      "deviceName": UIDevice.current.name,
    ]
  }

  static func getItem(key: String) -> String? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
      kSecAttrSynchronizable as String: kCFBooleanTrue as Any,
      kSecReturnData as String: kCFBooleanTrue as Any,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let rawData = item as? Data else {
      return nil
    }
    if rawData.starts(with: compressedPrefix) {
      let body = rawData.dropFirst(compressedPrefix.count)
      guard let decompressed = try? (Data(body) as NSData).decompressed(using: .zlib) as Data else {
        return nil
      }
      return String(data: decompressed, encoding: .utf8)
    }
    return String(data: rawData, encoding: .utf8)
  }

  static func setItem(key: String, value: String) -> Bool {
    guard let utf8 = value.data(using: .utf8) else { return false }
    let payload: Data
    if utf8.count > 256,
       let compressed = try? (utf8 as NSData).compressed(using: .zlib) as Data,
       compressed.count + compressedPrefix.count < utf8.count {
      var wrapped = Data(capacity: compressedPrefix.count + compressed.count)
      wrapped.append(compressedPrefix)
      wrapped.append(compressed)
      payload = wrapped
    } else {
      payload = utf8
    }

    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
      kSecAttrSynchronizable as String: kCFBooleanTrue as Any,
    ]
    let updateAttributes: [String: Any] = [
      kSecValueData as String: payload,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
    ]
    let updateStatus = SecItemUpdate(query as CFDictionary, updateAttributes as CFDictionary)
    if updateStatus == errSecSuccess {
      return true
    }
    if updateStatus != errSecItemNotFound {
      SecItemDelete(query as CFDictionary)
    }
    var addQuery = query
    addQuery[kSecValueData as String] = payload
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    return SecItemAdd(addQuery as CFDictionary, nil) == errSecSuccess
  }

  static func removeItem(key: String) -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
      kSecAttrSynchronizable as String: kCFBooleanTrue as Any,
    ]
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }

  static func clearAll() -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrSynchronizable as String: kCFBooleanTrue as Any,
    ]
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }
}
