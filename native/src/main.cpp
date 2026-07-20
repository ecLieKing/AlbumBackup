#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <bcrypt.h>
#include <cfgmgr32.h>
#include <devpkey.h>
#include <portabledeviceapi.h>
#include <portabledevice.h>
#include <propvarutil.h>
#include <wrl/client.h>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

using Microsoft::WRL::ComPtr;
using namespace winrt::Windows::Data::Json;
namespace fs = std::filesystem;

namespace {

std::mutex output_mutex;
std::mutex cancel_mutex;
std::unordered_map<std::wstring, std::shared_ptr<std::atomic_bool>> cancel_flags;

enum class OperationPhase { idle, enumerating, transferring };

struct ActiveOperation {
  explicit ActiveOperation(std::shared_ptr<std::atomic_bool> flag, OperationPhase current_phase)
      : cancelled(std::move(flag)), phase(current_phase) {}

  std::shared_ptr<std::atomic_bool> cancelled;
  OperationPhase phase;
  std::mutex interfaces_mutex;
  ComPtr<IPortableDevice> device;
  ComPtr<IPortableDeviceContent> content;
  ComPtr<IEnumPortableDeviceObjectIDs> enumerator;
  ComPtr<IPortableDeviceResources> resources;
  ComPtr<IPortableDeviceDataStream> data_stream;
};

std::unordered_map<std::wstring, std::shared_ptr<ActiveOperation>> active_operations;

std::wstring phase_name(OperationPhase phase) {
  if (phase == OperationPhase::enumerating) return L"enumerating";
  if (phase == OperationPhase::transferring) return L"transferring";
  return L"idle";
}

void register_active_operation(const std::wstring& task_id, const std::shared_ptr<ActiveOperation>& operation) {
  std::scoped_lock lock(cancel_mutex); active_operations[task_id] = operation;
}

void remove_active_operation(const std::wstring& task_id, const std::shared_ptr<ActiveOperation>& operation) {
  std::scoped_lock lock(cancel_mutex);
  const auto found = active_operations.find(task_id);
  if (found != active_operations.end() && found->second == operation) active_operations.erase(found);
}

OperationPhase cancel_active_operation(const std::wstring& task_id) {
  std::shared_ptr<ActiveOperation> operation;
  {
    std::scoped_lock lock(cancel_mutex);
    const auto found = active_operations.find(task_id);
    if (found != active_operations.end()) operation = found->second;
  }
  if (!operation) return OperationPhase::idle;
  operation->cancelled->store(true);
  ComPtr<IPortableDevice> device; ComPtr<IPortableDeviceContent> content;
  ComPtr<IEnumPortableDeviceObjectIDs> enumerator; ComPtr<IPortableDeviceResources> resources;
  ComPtr<IPortableDeviceDataStream> data_stream;
  {
    std::scoped_lock lock(operation->interfaces_mutex);
    device = operation->device; content = operation->content; enumerator = operation->enumerator;
    resources = operation->resources; data_stream = operation->data_stream;
  }
  // 优先取消最具体的挂起调用，再通知设备级客户端；任何单项不支持都不影响其余清理。
  if (data_stream) data_stream->Cancel();
  if (enumerator) enumerator->Cancel();
  if (resources) resources->Cancel();
  if (content) content->Cancel();
  if (device) device->Cancel();
  return operation->phase;
}

std::shared_ptr<std::atomic_bool> get_cancel_flag(const std::wstring& task_id, bool cancelled_if_missing) {
  std::scoped_lock lock(cancel_mutex);
  const auto found = cancel_flags.find(task_id);
  if (found != cancel_flags.end()) return found->second;
  auto flag = std::make_shared<std::atomic_bool>(cancelled_if_missing);
  cancel_flags[task_id] = flag;
  return flag;
}

void remove_cancel_flag(const std::wstring& task_id, const std::shared_ptr<std::atomic_bool>& flag) {
  std::scoped_lock lock(cancel_mutex);
  const auto found = cancel_flags.find(task_id);
  if (found != cancel_flags.end() && found->second == flag) cancel_flags.erase(found);
}

void check(HRESULT value, const char* message) {
  if (FAILED(value)) throw winrt::hresult_error(value, winrt::to_hstring(message));
}

std::string utf8(const std::wstring& value) {
  if (value.empty()) return {};
  const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (size <= 0) throw std::runtime_error("UTF-16 转 UTF-8 失败");
  std::string result(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), result.data(), size, nullptr, nullptr);
  return result;
}

std::wstring wide(const std::string& value) {
  if (value.empty()) return {};
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), nullptr, 0);
  if (size <= 0) throw std::runtime_error("UTF-8 转 UTF-16 失败");
  std::wstring result(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()), result.data(), size);
  return result;
}

std::string lower_ascii(std::string value) {
  std::transform(value.begin(), value.end(), value.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return value;
}

std::string sha256_hex(const std::string& input) {
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  DWORD object_size = 0, hash_size = 0, received = 0;
  if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) throw std::runtime_error("无法初始化 SHA-256");
  auto cleanup = [&]() { if (hash) BCryptDestroyHash(hash); if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0); };
  if (BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&object_size), sizeof(object_size), &received, 0) < 0 ||
      BCryptGetProperty(algorithm, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hash_size), sizeof(hash_size), &received, 0) < 0) { cleanup(); throw std::runtime_error("无法读取 SHA-256 参数"); }
  std::vector<UCHAR> object(object_size), digest(hash_size);
  if (BCryptCreateHash(algorithm, &hash, object.data(), object_size, nullptr, 0, 0) < 0 ||
      BCryptHashData(hash, reinterpret_cast<PUCHAR>(const_cast<char*>(input.data())), static_cast<ULONG>(input.size()), 0) < 0 ||
      BCryptFinishHash(hash, digest.data(), hash_size, 0) < 0) { cleanup(); throw std::runtime_error("SHA-256 计算失败"); }
  cleanup();
  static constexpr char digits[] = "0123456789abcdef";
  std::string output; output.reserve(digest.size() * 2);
  for (const auto byte : digest) { output.push_back(digits[byte >> 4]); output.push_back(digits[byte & 0x0f]); }
  return output;
}

void send_json(const JsonObject& object) {
  const std::string body = winrt::to_string(object.Stringify());
  if (body.size() > UINT32_MAX) return;
  const uint32_t size = static_cast<uint32_t>(body.size());
  std::scoped_lock lock(output_mutex);
  std::cout.write(reinterpret_cast<const char*>(&size), sizeof(size));
  std::cout.write(body.data(), static_cast<std::streamsize>(body.size()));
  std::cout.flush();
}

JsonObject response(uint32_t id, const IJsonValue& result) {
  JsonObject object; object.SetNamedValue(L"id", JsonValue::CreateNumberValue(id)); object.SetNamedValue(L"result", result); return object;
}

void send_error(uint32_t id, const std::string& message) {
  JsonObject detail; detail.SetNamedValue(L"message", JsonValue::CreateStringValue(winrt::to_hstring(message)));
  JsonObject object; object.SetNamedValue(L"id", JsonValue::CreateNumberValue(id)); object.SetNamedValue(L"error", detail); send_json(object);
}

std::wstring get_string(const JsonObject& object, const wchar_t* name) {
  return std::wstring(object.GetNamedString(name));
}

std::wstring manager_string(IPortableDeviceManager* manager, HRESULT (STDMETHODCALLTYPE IPortableDeviceManager::*method)(LPCWSTR, LPWSTR, DWORD*), const std::wstring& id) {
  DWORD count = 0;
  (manager->*method)(id.c_str(), nullptr, &count);
  if (!count) return {};
  std::vector<wchar_t> buffer(count);
  if (FAILED((manager->*method)(id.c_str(), buffer.data(), &count))) return {};
  return std::wstring(buffer.data());
}

std::vector<std::wstring> device_ids() {
  ComPtr<IPortableDeviceManager> manager;
  check(CoCreateInstance(CLSID_PortableDeviceManager, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&manager)), "无法创建 WPD 设备管理器");
  DWORD count = 0; check(manager->GetDevices(nullptr, &count), "无法统计 WPD 设备");
  if (!count) return {};
  std::vector<PWSTR> raw(count, nullptr); check(manager->GetDevices(raw.data(), &count), "无法枚举 WPD 设备");
  std::vector<std::wstring> result;
  for (DWORD index = 0; index < count; ++index) { if (raw[index]) { result.emplace_back(raw[index]); CoTaskMemFree(raw[index]); } }
  return result;
}

ComPtr<IPortableDevice> open_device(const std::wstring& id) {
  ComPtr<IPortableDeviceValues> client;
  check(CoCreateInstance(CLSID_PortableDeviceValues, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&client)), "无法创建 WPD 客户端信息");
  client->SetStringValue(WPD_CLIENT_NAME, L"本地相册备份");
  client->SetUnsignedIntegerValue(WPD_CLIENT_MAJOR_VERSION, 1);
  client->SetUnsignedIntegerValue(WPD_CLIENT_MINOR_VERSION, 0);
  client->SetUnsignedIntegerValue(WPD_CLIENT_REVISION, 0);
  client->SetUnsignedIntegerValue(WPD_CLIENT_SECURITY_QUALITY_OF_SERVICE, SECURITY_IMPERSONATION);
  ComPtr<IPortableDevice> device;
  HRESULT hr = CoCreateInstance(CLSID_PortableDeviceFTM, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&device));
  if (FAILED(hr)) check(CoCreateInstance(CLSID_PortableDevice, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&device)), "无法创建 WPD 设备实例");
  check(device->Open(id.c_str(), client.Get()), "无法打开手机，请保持手机解锁并允许访问");
  return device;
}

ComPtr<IPortableDeviceValues> values_for(IPortableDeviceContent* content, const std::wstring& id, const std::vector<PROPERTYKEY>& keys) {
  ComPtr<IPortableDeviceProperties> properties; check(content->Properties(&properties), "无法读取 WPD 属性接口");
  ComPtr<IPortableDeviceKeyCollection> collection; check(CoCreateInstance(CLSID_PortableDeviceKeyCollection, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&collection)), "无法创建属性集合");
  for (const auto& key : keys) collection->Add(key);
  ComPtr<IPortableDeviceValues> values; check(properties->GetValues(id.c_str(), collection.Get(), &values), "无法读取 WPD 对象属性");
  return values;
}

std::wstring string_property(IPortableDeviceValues* values, REFPROPERTYKEY key) {
  PWSTR raw = nullptr; if (FAILED(values->GetStringValue(key, &raw)) || !raw) return {};
  std::wstring result(raw); CoTaskMemFree(raw); return result;
}

uint64_t uint64_property(IPortableDeviceValues* values, REFPROPERTYKEY key) {
  ULONGLONG value = 0; return SUCCEEDED(values->GetUnsignedLargeIntegerValue(key, &value)) ? value : 0;
}

GUID guid_property(IPortableDeviceValues* values, REFPROPERTYKEY key) {
  GUID value{}; values->GetGuidValue(key, &value); return value;
}

std::string date_property(IPortableDeviceValues* values, REFPROPERTYKEY key) {
  PROPVARIANT value; PropVariantInit(&value);
  if (FAILED(values->GetValue(key, &value))) return {};
  SYSTEMTIME time{}; bool ok = false;
  if (value.vt == VT_DATE) ok = VariantTimeToSystemTime(value.date, &time) != FALSE;
  else if (value.vt == VT_FILETIME) ok = FileTimeToSystemTime(&value.filetime, &time) != FALSE;
  PropVariantClear(&value);
  if (!ok) return {};
  char buffer[32]{}; sprintf_s(buffer, "%04u-%02u-%02uT%02u:%02u:%02uZ", time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond); return buffer;
}

std::vector<std::wstring> children(IPortableDeviceContent* content, const std::wstring& parent, const std::shared_ptr<ActiveOperation>& operation = nullptr) {
  ComPtr<IEnumPortableDeviceObjectIDs> enumerator; check(content->EnumObjects(0, parent.c_str(), nullptr, &enumerator), "无法枚举手机目录");
  if (operation) { std::scoped_lock lock(operation->interfaces_mutex); operation->enumerator = enumerator; }
  std::vector<std::wstring> result;
  try {
    while (true) {
      if (operation && operation->cancelled->load()) { enumerator->Cancel(); throw std::runtime_error("操作已取消"); }
      PWSTR batch[32]{}; DWORD fetched = 0; HRESULT hr = enumerator->Next(32, batch, &fetched);
      for (DWORD i = 0; i < fetched; ++i) { if (batch[i]) { result.emplace_back(batch[i]); CoTaskMemFree(batch[i]); } }
      if (hr == S_FALSE || fetched == 0) break; check(hr, "读取手机目录失败");
    }
  } catch (...) {
    if (operation) { std::scoped_lock lock(operation->interfaces_mutex); if (operation->enumerator.Get() == enumerator.Get()) operation->enumerator.Reset(); }
    throw;
  }
  if (operation) { std::scoped_lock lock(operation->interfaces_mutex); if (operation->enumerator.Get() == enumerator.Get()) operation->enumerator.Reset(); }
  return result;
}

struct ObjectInfo {
  std::wstring id, persistent, name;
  GUID content_type{}, functional_category{};
  uint64_t size = 0;
  std::string captured, created, modified;
};

ObjectInfo object_info(IPortableDeviceContent* content, const std::wstring& id) {
  auto values = values_for(content, id, { WPD_OBJECT_ID, WPD_OBJECT_PERSISTENT_UNIQUE_ID, WPD_OBJECT_NAME, WPD_OBJECT_ORIGINAL_FILE_NAME, WPD_OBJECT_CONTENT_TYPE, WPD_FUNCTIONAL_OBJECT_CATEGORY, WPD_OBJECT_SIZE, WPD_OBJECT_DATE_AUTHORED, WPD_OBJECT_DATE_CREATED, WPD_OBJECT_DATE_MODIFIED });
  ObjectInfo info; info.id = id; info.persistent = string_property(values.Get(), WPD_OBJECT_PERSISTENT_UNIQUE_ID);
  info.name = string_property(values.Get(), WPD_OBJECT_ORIGINAL_FILE_NAME); if (info.name.empty()) info.name = string_property(values.Get(), WPD_OBJECT_NAME);
  info.content_type = guid_property(values.Get(), WPD_OBJECT_CONTENT_TYPE); info.functional_category = guid_property(values.Get(), WPD_FUNCTIONAL_OBJECT_CATEGORY);
  info.size = uint64_property(values.Get(), WPD_OBJECT_SIZE); info.captured = date_property(values.Get(), WPD_OBJECT_DATE_AUTHORED);
  info.created = date_property(values.Get(), WPD_OBJECT_DATE_CREATED); info.modified = date_property(values.Get(), WPD_OBJECT_DATE_MODIFIED); return info;
}

std::string extension(const std::wstring& name) {
  return lower_ascii(utf8(fs::path(name).extension().wstring()));
}

std::optional<std::string> media_type(const ObjectInfo& info) {
  const std::string ext = extension(info.name);
  if (ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".gif" || ext == ".webp" || ext == ".heic" || ext == ".heif") return "image";
  if (ext == ".mp4" || ext == ".mov" || ext == ".3gp" || ext == ".webm") return "video";
  if (IsEqualGUID(info.content_type, WPD_CONTENT_TYPE_IMAGE)) return "image";
  if (IsEqualGUID(info.content_type, WPD_CONTENT_TYPE_VIDEO)) return "video";
  return std::nullopt;
}

std::vector<ObjectInfo> storage_roots(IPortableDeviceContent* content) {
  std::vector<ObjectInfo> roots;
  for (const auto& id : children(content, WPD_DEVICE_OBJECT_ID)) {
    auto info = object_info(content, id);
    if (IsEqualGUID(info.functional_category, WPD_FUNCTIONAL_CATEGORY_STORAGE)) roots.push_back(std::move(info));
    else if (IsEqualGUID(info.content_type, WPD_CONTENT_TYPE_FOLDER)) roots.push_back(std::move(info));
  }
  return roots;
}

JsonArray list_devices() {
  ComPtr<IPortableDeviceManager> manager; check(CoCreateInstance(CLSID_PortableDeviceManager, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&manager)), "无法创建 WPD 管理器");
  JsonArray array;
  for (const auto& id : device_ids()) {
    std::wstring friendly = manager_string(manager.Get(), &IPortableDeviceManager::GetDeviceFriendlyName, id);
    std::wstring manufacturer = manager_string(manager.Get(), &IPortableDeviceManager::GetDeviceManufacturer, id);
    std::wstring description = manager_string(manager.Get(), &IPortableDeviceManager::GetDeviceDescription, id);
    std::wstring protocol, serial, model;
    try {
      auto device = open_device(id); ComPtr<IPortableDeviceContent> content; check(device->Content(&content), "无法读取设备内容");
      auto values = values_for(content.Get(), WPD_DEVICE_OBJECT_ID, { WPD_DEVICE_PROTOCOL, WPD_DEVICE_SERIAL_NUMBER, WPD_DEVICE_MODEL, WPD_DEVICE_MANUFACTURER, WPD_DEVICE_FRIENDLY_NAME });
      protocol = string_property(values.Get(), WPD_DEVICE_PROTOCOL); serial = string_property(values.Get(), WPD_DEVICE_SERIAL_NUMBER); model = string_property(values.Get(), WPD_DEVICE_MODEL);
      if (manufacturer.empty()) manufacturer = string_property(values.Get(), WPD_DEVICE_MANUFACTURER);
      if (friendly.empty()) friendly = string_property(values.Get(), WPD_DEVICE_FRIENDLY_NAME);
    } catch (...) { /* 锁屏设备仍显示在列表中 */ }
    if (friendly.empty()) friendly = description.empty() ? L"安卓设备" : description;
    if (model.empty()) model = description;
    const std::string detail = protocol.empty() ? utf8(id) : utf8(protocol);
    const std::string probe = lower_ascii(detail + " " + utf8(id));
    const std::string transport = probe.find("ptp") != std::string::npos ? "PTP" : probe.find("mtp") != std::string::npos ? "MTP" : "WPD_UNKNOWN";
    const std::string stable = sha256_hex(serial.empty() ? utf8(id) : utf8(serial));
    JsonObject item;
    item.SetNamedValue(L"id", JsonValue::CreateStringValue(id)); item.SetNamedValue(L"stableId", JsonValue::CreateStringValue(winrt::to_hstring(stable)));
    item.SetNamedValue(L"shortId", JsonValue::CreateStringValue(winrt::to_hstring(stable.substr(0, 8)))); item.SetNamedValue(L"name", JsonValue::CreateStringValue(friendly));
    item.SetNamedValue(L"manufacturer", JsonValue::CreateStringValue(manufacturer)); item.SetNamedValue(L"model", JsonValue::CreateStringValue(model));
    item.SetNamedValue(L"transport", JsonValue::CreateStringValue(winrt::to_hstring(transport))); item.SetNamedValue(L"transportDetail", JsonValue::CreateStringValue(winrt::to_hstring(detail)));
    array.Append(item);
  }
  return array;
}

JsonArray list_folders(const std::wstring& device_id) {
  auto device = open_device(device_id); ComPtr<IPortableDeviceContent> content; check(device->Content(&content), "无法读取手机内容");
  JsonArray array;
  for (const auto& storage : storage_roots(content.Get())) {
    for (const auto& id : children(content.Get(), storage.id)) {
      const auto info = object_info(content.Get(), id);
      if (!IsEqualGUID(info.content_type, WPD_CONTENT_TYPE_FOLDER)) continue;
      const std::string name_lower = lower_ascii(utf8(info.name));
      JsonObject item; item.SetNamedValue(L"objectId", JsonValue::CreateStringValue(info.id)); item.SetNamedValue(L"persistentId", JsonValue::CreateStringValue(info.persistent));
      item.SetNamedValue(L"name", JsonValue::CreateStringValue(info.name)); item.SetNamedValue(L"path", JsonValue::CreateStringValue(storage.name + L"/" + info.name));
      item.SetNamedValue(L"storageId", JsonValue::CreateStringValue(storage.id)); item.SetNamedValue(L"hasChildren", JsonValue::CreateBooleanValue(true));
      item.SetNamedValue(L"selected", JsonValue::CreateBooleanValue(name_lower == "dcim" || name_lower == "pictures")); array.Append(item);
    }
  }
  return array;
}

void collect_media(IPortableDeviceContent* content, const std::wstring& parent, const std::wstring& relative, JsonArray& output, const std::shared_ptr<ActiveOperation>& operation) {
  if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
  for (const auto& id : children(content, parent, operation)) {
    if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
    const auto info = object_info(content, id);
    const std::wstring next = relative.empty() ? info.name : relative + L"/" + info.name;
    if (IsEqualGUID(info.content_type, WPD_CONTENT_TYPE_FOLDER)) { collect_media(content, info.id, next, output, operation); continue; }
    const auto type = media_type(info); if (!type) continue;
    JsonObject item; item.SetNamedValue(L"objectId", JsonValue::CreateStringValue(info.id)); item.SetNamedValue(L"persistentId", JsonValue::CreateStringValue(info.persistent.empty() ? info.id : info.persistent));
    item.SetNamedValue(L"name", JsonValue::CreateStringValue(info.name)); item.SetNamedValue(L"relativePath", JsonValue::CreateStringValue(next));
    item.SetNamedValue(L"size", JsonValue::CreateNumberValue(static_cast<double>(info.size))); item.SetNamedValue(L"mediaType", JsonValue::CreateStringValue(winrt::to_hstring(*type)));
    item.SetNamedValue(L"extension", JsonValue::CreateStringValue(winrt::to_hstring(extension(info.name))));
    if (info.captured.empty()) item.SetNamedValue(L"capturedAt", JsonValue::CreateNullValue()); else item.SetNamedValue(L"capturedAt", JsonValue::CreateStringValue(winrt::to_hstring(info.captured)));
    if (info.created.empty()) item.SetNamedValue(L"createdAt", JsonValue::CreateNullValue()); else item.SetNamedValue(L"createdAt", JsonValue::CreateStringValue(winrt::to_hstring(info.created)));
    if (info.modified.empty()) item.SetNamedValue(L"modifiedAt", JsonValue::CreateNullValue()); else item.SetNamedValue(L"modifiedAt", JsonValue::CreateStringValue(winrt::to_hstring(info.modified)));
    output.Append(item);
  }
}

JsonArray enumerate_media(const std::wstring& device_id, const JsonArray& folder_ids, const std::shared_ptr<ActiveOperation>& operation) {
  if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
  auto device = open_device(device_id); ComPtr<IPortableDeviceContent> content; check(device->Content(&content), "无法读取手机内容");
  { std::scoped_lock lock(operation->interfaces_mutex); operation->device = device; operation->content = content; }
  JsonArray output;
  for (uint32_t index = 0; index < folder_ids.Size(); ++index) {
    if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
    const std::wstring id(folder_ids.GetStringAt(index)); const auto info = object_info(content.Get(), id); collect_media(content.Get(), id, info.name, output, operation);
  }
  return output;
}

uint64_t transfer_object(const std::wstring& device_id, const std::wstring& object_id, const std::wstring& target, const std::shared_ptr<ActiveOperation>& operation) {
  if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
  auto device = open_device(device_id); ComPtr<IPortableDeviceContent> content; check(device->Content(&content), "无法读取手机内容");
  { std::scoped_lock lock(operation->interfaces_mutex); operation->device = device; operation->content = content; }
  const auto info = object_info(content.Get(), object_id);
  ComPtr<IPortableDeviceResources> resources; check(content->Transfer(&resources), "无法打开手机资源流");
  DWORD optimal = 1024 * 1024; ComPtr<IStream> stream; check(resources->GetStream(object_id.c_str(), WPD_RESOURCE_DEFAULT, STGM_READ, &optimal, &stream), "无法读取媒体文件流");
  ComPtr<IPortableDeviceDataStream> data_stream; stream.As(&data_stream);
  { std::scoped_lock lock(operation->interfaces_mutex); operation->resources = resources; operation->data_stream = data_stream; }
  optimal = std::clamp<DWORD>(optimal, 64 * 1024, 4 * 1024 * 1024); std::vector<unsigned char> buffer(optimal);
  HANDLE file = CreateFileW(target.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
  if (file == INVALID_HANDLE_VALUE) throw winrt::hresult_error(HRESULT_FROM_WIN32(GetLastError()), L"无法创建暂存文件");
  uint64_t total = 0;
  try {
    while (!operation->cancelled->load()) {
      ULONG read = 0; check(stream->Read(buffer.data(), static_cast<ULONG>(buffer.size()), &read), "读取手机媒体失败"); if (!read) break;
      DWORD written = 0; if (!WriteFile(file, buffer.data(), read, &written, nullptr) || written != read) throw winrt::hresult_error(HRESULT_FROM_WIN32(GetLastError()), L"写入暂存文件失败");
      total += written;
    }
    if (operation->cancelled->load()) throw std::runtime_error("操作已取消");
    auto parse_time = [](const std::string& text, FILETIME& result) {
      if (text.empty()) return false;
      SYSTEMTIME value{}; unsigned milliseconds = 0;
      const int fields = sscanf_s(text.c_str(), "%hu-%hu-%huT%hu:%hu:%hu.%uZ", &value.wYear, &value.wMonth, &value.wDay, &value.wHour, &value.wMinute, &value.wSecond, &milliseconds);
      if (fields < 6) return false; value.wMilliseconds = static_cast<WORD>(std::min(milliseconds, 999u));
      return SystemTimeToFileTime(&value, &result) != FALSE;
    };
    FILETIME created{}, modified{};
    const bool has_created = parse_time(info.created.empty() ? info.captured : info.created, created);
    const bool has_modified = parse_time(info.modified.empty() ? info.captured : info.modified, modified);
    if (has_created || has_modified) SetFileTime(file, has_created ? &created : nullptr, nullptr, has_modified ? &modified : nullptr);
    if (!FlushFileBuffers(file)) throw winrt::hresult_error(HRESULT_FROM_WIN32(GetLastError()), L"无法刷新暂存文件");
    CloseHandle(file); return total;
  } catch (...) { CloseHandle(file); DeleteFileW(target.c_str()); throw; }
}

bool parse_file_time(const std::wstring& text, FILETIME& result) {
  if (text.empty()) return false;
  SYSTEMTIME value{}; unsigned milliseconds = 0;
  const int fields = swscanf_s(text.c_str(), L"%hu-%hu-%huT%hu:%hu:%hu.%uZ", &value.wYear, &value.wMonth, &value.wDay, &value.wHour, &value.wMinute, &value.wSecond, &milliseconds);
  if (fields < 6) return false; value.wMilliseconds = static_cast<WORD>(std::min(milliseconds, 999u));
  return SystemTimeToFileTime(&value, &result) != FALSE;
}

void set_file_times(const JsonArray& entries) {
  for (uint32_t index = 0; index < entries.Size(); ++index) {
    const JsonObject item = entries.GetObjectAt(index);
    const std::wstring target(item.GetNamedString(L"path"));
    const bool directory = item.GetNamedBoolean(L"directory", false);
    FILETIME created{}, modified{};
    const std::wstring created_text(item.GetNamedString(L"createdAt")); const std::wstring modified_text(item.GetNamedString(L"modifiedAt"));
    if (!parse_file_time(created_text, created) || !parse_file_time(modified_text, modified)) throw std::runtime_error("文件日期格式无效");
    const DWORD flags = directory ? FILE_FLAG_BACKUP_SEMANTICS : FILE_ATTRIBUTE_NORMAL;
    HANDLE file = CreateFileW(target.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, flags, nullptr);
    if (file == INVALID_HANDLE_VALUE) throw winrt::hresult_error(HRESULT_FROM_WIN32(GetLastError()), L"无法打开目标以恢复日期");
    const BOOL updated = SetFileTime(file, &created, nullptr, &modified); const DWORD error = updated ? ERROR_SUCCESS : GetLastError(); CloseHandle(file);
    if (!updated) throw winrt::hresult_error(HRESULT_FROM_WIN32(error), L"无法恢复目标创建/修改日期");
  }
}

void handle_request(uint32_t id, std::string body) {
  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  try {
    const JsonObject request = JsonObject::Parse(winrt::to_hstring(body)); const std::wstring method(request.GetNamedString(L"method")); const JsonObject params = request.GetNamedObject(L"params");
    if (method == L"ping") send_json(response(id, JsonValue::CreateStringValue(L"pong")));
    else if (method == L"listDevices") send_json(response(id, list_devices()));
    else if (method == L"listFolders") send_json(response(id, list_folders(get_string(params, L"deviceId"))));
    else if (method == L"enumerateMedia") {
      const std::wstring task_id = get_string(params, L"taskId"); const auto flag = get_cancel_flag(task_id, false);
      const auto operation = std::make_shared<ActiveOperation>(flag, OperationPhase::enumerating); register_active_operation(task_id, operation);
      try {
        const auto result = enumerate_media(get_string(params, L"deviceId"), params.GetNamedArray(L"folderIds"), operation);
        remove_active_operation(task_id, operation); remove_cancel_flag(task_id, flag); send_json(response(id, result));
      } catch (...) { remove_active_operation(task_id, operation); remove_cancel_flag(task_id, flag); throw; }
    }
    else if (method == L"cancel") {
      const std::wstring task_id = get_string(params, L"taskId"); const auto flag = get_cancel_flag(task_id, true); flag->store(true);
      const auto phase = cancel_active_operation(task_id);
      // 若取消恰好发生在两个 WPD 请求之间，保留标记供下一个请求读取；超时后自动清理。
      std::thread([task_id, flag]() { std::this_thread::sleep_for(std::chrono::seconds(30)); remove_cancel_flag(task_id, flag); }).detach();
      JsonObject result; result.SetNamedValue(L"accepted", JsonValue::CreateBooleanValue(true)); result.SetNamedValue(L"phase", JsonValue::CreateStringValue(phase_name(phase)));
      send_json(response(id, result));
    } else if (method == L"transfer") {
      const std::wstring task_id = get_string(params, L"taskId"); const auto flag = get_cancel_flag(task_id, false);
      const auto operation = std::make_shared<ActiveOperation>(flag, OperationPhase::transferring); register_active_operation(task_id, operation);
      try {
        const auto bytes = transfer_object(get_string(params, L"deviceId"), get_string(params, L"objectId"), get_string(params, L"targetPath"), operation);
        remove_active_operation(task_id, operation); remove_cancel_flag(task_id, flag);
        JsonObject result; result.SetNamedValue(L"bytesWritten", JsonValue::CreateNumberValue(static_cast<double>(bytes))); send_json(response(id, result));
      } catch (...) { remove_active_operation(task_id, operation); remove_cancel_flag(task_id, flag); throw; }
    } else if (method == L"setFileTimes") {
      set_file_times(params.GetNamedArray(L"entries"));
      send_json(response(id, JsonValue::CreateBooleanValue(true)));
    } else throw std::runtime_error("未知 WPD RPC 方法");
  } catch (const winrt::hresult_error& error) { send_error(id, winrt::to_string(error.message())); }
    catch (const std::exception& error) { send_error(id, error.what()); }
  winrt::uninit_apartment();
}

} // namespace

int main() {
  _setmode(_fileno(stdin), _O_BINARY); _setmode(_fileno(stdout), _O_BINARY); SetConsoleOutputCP(CP_UTF8);
  std::ios::sync_with_stdio(false);
  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  while (true) {
    uint32_t size = 0; std::cin.read(reinterpret_cast<char*>(&size), sizeof(size)); if (!std::cin) break;
    if (size == 0 || size > 64 * 1024 * 1024) break;
    std::string body(size, '\0'); std::cin.read(body.data(), static_cast<std::streamsize>(size)); if (!std::cin) break;
    try {
      const auto object = JsonObject::Parse(winrt::to_hstring(body)); const auto id = static_cast<uint32_t>(object.GetNamedNumber(L"id"));
      std::thread(handle_request, id, std::move(body)).detach();
    } catch (const winrt::hresult_error& error) {
      std::cerr << "Malformed RPC frame: " << winrt::to_string(error.message()) << std::endl;
    } catch (const std::exception& error) {
      std::cerr << "Malformed RPC frame: " << error.what() << std::endl;
    }
  }
  winrt::uninit_apartment();
  return 0;
}
