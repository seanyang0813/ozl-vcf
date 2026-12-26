cmake_minimum_required(VERSION 3.20)
project(ozl_vcf_packer LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(ZLIB REQUIRED)
find_package(Threads REQUIRED)

set(OPENZL_SRC_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../third_party/openzl")
set(OPENZL_BUILD_DIR "${CMAKE_CURRENT_SOURCE_DIR}/build-openzl")

# Locate prebuilt OpenZL archives in packer/build-openzl
file(GLOB_RECURSE OPENZL_LIBS
    "${OPENZL_BUILD_DIR}/libopenzl.a"
    "${OPENZL_BUILD_DIR}/cpp/libopenzl_cpp.a"
    "${OPENZL_BUILD_DIR}/tools/training/libtools_training.a"
    "${OPENZL_BUILD_DIR}/tools/ml_selector/libml_selector.a"
    "${OPENZL_BUILD_DIR}/tools/ml_selector/xgboost-install/lib/libxgboost.a"
    "${OPENZL_BUILD_DIR}/tools/ml_selector/xgboost-install/lib/libdmlc.a"
    "${OPENZL_BUILD_DIR}/tools/io/libtools_io.a"
    "${OPENZL_BUILD_DIR}/tools/logger/liblogger.a"
    "${OPENZL_BUILD_DIR}/tools/time/libtime.a"
    "${OPENZL_BUILD_DIR}/tools/fileio/libfileio.a"
    "${OPENZL_BUILD_DIR}/tools/arg/libarg.a"
    "${OPENZL_BUILD_DIR}/_deps/*/libzstd.a"
    "${OPENZL_BUILD_DIR}/deps/*/libzstd.a"
    "${OPENZL_BUILD_DIR}/**/libzstd.a"
    "${OPENZL_BUILD_DIR}/**/liblz4.a"
)

add_executable(ozl-vcf
    src/main.cpp
    src/vcf_reader.cpp
    src/packer.cpp
    src/bio_model.cpp
)

target_include_directories(ozl-vcf PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${OPENZL_SRC_DIR}"
    "${OPENZL_SRC_DIR}/include"
    "${OPENZL_SRC_DIR}/src"
    "${OPENZL_SRC_DIR}/cpp/include"
    "${OPENZL_BUILD_DIR}/include"
)

target_compile_options(ozl-vcf PRIVATE -O3 -Wall -Wextra)

if(APPLE)
    target_link_libraries(ozl-vcf PRIVATE
        ${OPENZL_LIBS}
        ZLIB::ZLIB
        Threads::Threads
    )
else()
    target_link_libraries(ozl-vcf PRIVATE
        "-Wl,--start-group"
        ${OPENZL_LIBS}
        "-Wl,--end-group"
        ZLIB::ZLIB
        Threads::Threads
    )
endif()
