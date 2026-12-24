#pragma once

#include <cstdint>
#include <cstring>
#include <string_view>
#include <vector>

namespace ozl_vcf {

inline constexpr uint32_t kBloomSalt[8] = {
    0x47b6137bU, 0x44974d91U, 0x8824ad5bU, 0xa2b7289dU,
    0x705495c7U, 0x2df1424bU, 0x9efc4947U, 0x5c6bfb31U
};

inline uint32_t rotl32(uint32_t x, int r) {
    return (x << r) | (x >> (32 - r));
}

inline uint32_t fmix32(uint32_t h) {
    h ^= h >> 16;
    h *= 0x85ebca6bU;
    h ^= h >> 13;
    h *= 0xc2b2ae35U;
    h ^= h >> 16;
    return h;
}

// MurmurHash3_x86_32 - 100% bit-identical to TypeScript Math.imul version
inline uint32_t murmur3_32(const uint8_t* data, size_t len, uint32_t seed) {
    constexpr uint32_t c1 = 0xcc9e2d51U;
    constexpr uint32_t c2 = 0x1b873593U;
    uint32_t h1 = seed;

    const size_t nblocks = len / 4;
    for (size_t i = 0; i < nblocks; ++i) {
        uint32_t k1 = static_cast<uint32_t>(data[i * 4]) |
                      (static_cast<uint32_t>(data[i * 4 + 1]) << 8) |
                      (static_cast<uint32_t>(data[i * 4 + 2]) << 16) |
                      (static_cast<uint32_t>(data[i * 4 + 3]) << 24);
        k1 *= c1;
        k1 = rotl32(k1, 15);
        k1 *= c2;

        h1 ^= k1;
        h1 = rotl32(h1, 13);
        h1 = h1 * 5U + 0xe6546b64U;
    }

    const uint8_t* tail = data + nblocks * 4;
    uint32_t k1 = 0;
    switch (len & 3) {
        case 3:
            k1 ^= static_cast<uint32_t>(tail[2]) << 16;
            [[fallthrough]];
        case 2:
            k1 ^= static_cast<uint32_t>(tail[1]) << 8;
            [[fallthrough]];
        case 1:
            k1 ^= static_cast<uint32_t>(tail[0]);
            k1 *= c1;
            k1 = rotl32(k1, 15);
            k1 *= c2;
            h1 ^= k1;
            break;
        default:
            break;
    }

    h1 ^= static_cast<uint32_t>(len);
    return fmix32(h1);
}

// Sharded Split-Block Bloom filter for one chunk (num_shards shards, default 16).
// Shard routing: shard = h1 & (num_shards - 1), block_idx = (h1 >> 4) % blocks_per_shard.
struct ShardedSplitBlockBloom {
    uint32_t num_shards = 16;
    uint32_t blocks_per_shard = 0;
    // words[shard] has blocks_per_shard * 8 uint32_t
    std::vector<std::vector<uint32_t>> shards;

    ShardedSplitBlockBloom(uint32_t n_shards = 16, uint32_t blocks = 0)
        : num_shards(n_shards),
          blocks_per_shard(blocks),
          shards(n_shards, std::vector<uint32_t>(static_cast<size_t>(blocks) * 8, 0U)) {}

    void insert(std::string_view key) {
        if (blocks_per_shard == 0 || num_shards == 0 || key.empty()) return;
        const auto* bytes = reinterpret_cast<const uint8_t*>(key.data());
        const uint32_t h1 = murmur3_32(bytes, key.size(), 0x9747b28cU);
        const uint32_t h2 = murmur3_32(bytes, key.size(), 0x5bd1e995U);
        const uint32_t shard_idx = h1 % num_shards;
        const uint32_t block_idx = (h1 / num_shards) % blocks_per_shard;
        uint32_t* block = shards[shard_idx].data() + static_cast<size_t>(block_idx) * 8;
        for (int j = 0; j < 8; ++j) {
            const uint32_t bit = static_cast<uint32_t>(h2 * kBloomSalt[j]) >> 27;
            block[j] |= (1U << bit);
        }
    }

    void insert_vcf_id(std::string_view id_field) {
        if (id_field.empty() || id_field == ".") return;
        size_t pos = 0;
        while (pos < id_field.size()) {
            size_t semi = id_field.find(';', pos);
            std::string_view tok = (semi == std::string_view::npos)
                                       ? id_field.substr(pos)
                                       : id_field.substr(pos, semi - pos);
            if (!tok.empty() && tok != ".") {
                insert(tok);
            }
            if (semi == std::string_view::npos) break;
            pos = semi + 1;
        }
    }

    const uint8_t* shard_bytes(uint32_t s) const {
        return reinterpret_cast<const uint8_t*>(shards[s].data());
    }

    size_t shard_byte_size() const {
        return static_cast<size_t>(blocks_per_shard) * 8 * sizeof(uint32_t);
    }
};

} // namespace ozl_vcf
