#!/usr/bin/env sh
# 1-command installer for prebuilt vcfdrop CLI binaries (with ozl-vcf alias) from GitHub Releases
# Usage: curl -fsSL https://raw.githubusercontent.com/seanyang0813/vcfdrop/main/scripts/install.sh | sh
set -eu

REPO="seanyang0813/vcfdrop"
INSTALL_DIR="${VCFDROP_INSTALL_DIR:-${OZL_VCF_INSTALL_DIR:-$HOME/.local/bin}}"
VERSION="${VCFDROP_VERSION:-${OZL_VCF_VERSION:-latest}}"

OS="$(uname -s)"
ARCH="$(uname -m)"

case "${OS}-${ARCH}" in
  Linux-x86_64|Linux-amd64)
    TARGET="linux-x86_64"
    ;;
  Darwin-arm64|Darwin-aarch64)
    TARGET="macos-arm64"
    ;;
  *)
    echo "Unsupported platform: ${OS} ${ARCH}" >&2
    echo "Supported prebuilt targets: Linux x86_64, macOS arm64. Build from source via README.md." >&2
    exit 1
    ;;
esac

if [ "${VERSION}" = "latest" ]; then
  URL="https://github.com/${REPO}/releases/latest/download/vcfdrop-${TARGET}.tar.gz"
else
  URL="https://github.com/${REPO}/releases/download/${VERSION}/vcfdrop-${TARGET}.tar.gz"
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf "${TMPDIR}"' EXIT

echo "Downloading vcfdrop (${TARGET}, ${VERSION}) from ${URL}..."
if ! curl -fsSL "${URL}" -o "${TMPDIR}/vcfdrop.tar.gz"; then
  echo "Download failed. Check available releases at https://github.com/${REPO}/releases" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}"
tar -xzf "${TMPDIR}/vcfdrop.tar.gz" -C "${TMPDIR}"
mv "${TMPDIR}/vcfdrop" "${INSTALL_DIR}/vcfdrop"
chmod +x "${INSTALL_DIR}/vcfdrop"
ln -sf "${INSTALL_DIR}/vcfdrop" "${INSTALL_DIR}/ozl-vcf"

echo "Installed vcfdrop to ${INSTALL_DIR}/vcfdrop (with backward-compatible ozl-vcf alias)"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *) echo "Add to PATH: export PATH=\"${INSTALL_DIR}:\$PATH\"" ;;
esac
