#!/usr/bin/env sh
# 1-command installer for prebuilt ozl-vcf CLI binaries from GitHub Releases
# Usage: curl -fsSL https://raw.githubusercontent.com/seanyang0813/ozl-vcf/main/scripts/install.sh | sh
set -eu

REPO="seanyang0813/ozl-vcf"
INSTALL_DIR="${OZL_VCF_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${OZL_VCF_VERSION:-latest}"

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
  URL="https://github.com/${REPO}/releases/latest/download/ozl-vcf-${TARGET}.tar.gz"
else
  URL="https://github.com/${REPO}/releases/download/${VERSION}/ozl-vcf-${TARGET}.tar.gz"
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf "${TMPDIR}"' EXIT

echo "Downloading ozl-vcf (${TARGET}, ${VERSION}) from ${URL}..."
if ! curl -fsSL "${URL}" -o "${TMPDIR}/ozl-vcf.tar.gz"; then
  echo "Download failed. Check available releases at https://github.com/${REPO}/releases" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}"
tar -xzf "${TMPDIR}/ozl-vcf.tar.gz" -C "${TMPDIR}"
mv "${TMPDIR}/ozl-vcf" "${INSTALL_DIR}/ozl-vcf"
chmod +x "${INSTALL_DIR}/ozl-vcf"

echo "Installed ozl-vcf to ${INSTALL_DIR}/ozl-vcf"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *) echo "Add to PATH: export PATH=\"${INSTALL_DIR}:\$PATH\"" ;;
esac
