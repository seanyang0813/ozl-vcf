cmake_minimum_required(VERSION 3.20)
project(ozl_vcf_packer LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(ZLIB REQUIRED)
find_package(Threads REQUIRED)

# Prefer system libzstd; automatically fetch facebook/zstd if unavailable (e.g. clean macOS/Linux CI)
find_path(ZSTD_INCLUDE_DIR NAMES zstd.h)
find_library(ZSTD_LIBRARY NAMES zstd libzstd)

if(ZSTD_INCLUDE_DIR AND ZSTD_LIBRARY)
    message(STATUS "Using system libzstd: ${ZSTD_LIBRARY}")
    add_library(zstd_dep UNKNOWN IMPORTED)
    set_target_properties(zstd_dep PROPERTIES
        IMPORTED_LOCATION "${ZSTD_LIBRARY}"
        INTERFACE_INCLUDE_DIRECTORIES "${ZSTD_INCLUDE_DIR}"
    )
else()
    message(STATUS "System libzstd not found; fetching facebook/zstd v1.5.6 via FetchContent")
    include(FetchContent)
    set(ZSTD_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_SHARED OFF CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_STATIC ON CACHE BOOL "" FORCE)
    set(ZSTD_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    FetchContent_Declare(
        zstd
        URL https://github.com/facebook/zstd/releases/download/v1.5.6/zstd-1.5.6.tar.gz
        SOURCE_SUBDIR build/cmake
    )
    FetchContent_MakeAvailable(zstd)
    add_library(zstd_dep ALIAS libzstd_static)
endif()

add_executable(ozl-vcf
    src/main.cpp
    src/vcf_reader.cpp
    src/packer.cpp
)

target_include_directories(ozl-vcf PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
)

target_compile_options(ozl-vcf PRIVATE -O3 -Wall -Wextra)

target_link_libraries(ozl-vcf PRIVATE
    zstd_dep
    ZLIB::ZLIB
    Threads::Threads
)
