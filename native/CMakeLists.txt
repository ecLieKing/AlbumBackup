cmake_minimum_required(VERSION 3.25)
project(wpd_helper LANGUAGES CXX)

add_executable(wpd-helper src/main.cpp)
target_compile_features(wpd-helper PRIVATE cxx_std_20)
target_compile_definitions(wpd-helper PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00)
target_compile_options(wpd-helper PRIVATE /utf-8 /W4 /permissive- /EHsc)
target_link_libraries(wpd-helper PRIVATE PortableDeviceGuids Ole32 Propsys Bcrypt Cfgmgr32 WindowsApp)

set_target_properties(wpd-helper PROPERTIES
  MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>"
  RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_SOURCE_DIR}/../dist/native"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_SOURCE_DIR}/../dist/native"
  VS_DEBUGGER_WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}/.."
)
