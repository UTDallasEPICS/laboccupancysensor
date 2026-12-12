#include "flash_ring.h"

#include <algorithm>
#include <cstring>
#include <vector>

namespace presence {

static constexpr uint16_t MAGIC = 0x5142;
static constexpr uint32_t PENDING = 0xFFFFFFFF;

namespace {
struct Header {
  uint16_t magic, len;
  uint32_t seq, crc, state;
};
static_assert(sizeof(Header) == FlashRing::HEADER, "header layout");
}  // namespace

uint32_t FlashRing::crc32(uint32_t crc, const uint8_t *p, size_t n) {
  crc = ~crc;
  while (n--) {
    crc ^= *p++;
    for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1)));
  }
  return ~crc;
}

uint32_t FlashRing::record_crc(uint32_t seq, uint16_t len, const uint8_t *payload) {
  uint8_t head[6];
  memcpy(head, &seq, 4);
  memcpy(head + 4, &len, 2);
  return crc32(crc32(0, head, 6), payload, len);
}

bool FlashRing::init() {
  pending_.clear();
  const uint32_t sectors = io_.size() / SECTOR;
  if (sectors < 2) return false;
  std::vector<Entry> found;
  uint32_t best_seq = 0, best_end = 0;
  bool best_torn = false, any = false;
  std::vector<uint8_t> buf(SECTOR);
  for (uint32_t s = 0; s < sectors; s++) {
    const uint32_t base = s * SECTOR;
    if (!io_.read(base, buf.data(), SECTOR)) return false;
    uint32_t pos = 0, last_seq = 0;
    bool torn = false, has = false;
    while (pos + HEADER <= SECTOR) {
      Header h;
      memcpy(&h, &buf[pos], HEADER);
      if (h.magic == 0xFFFF) {
        // Free space, unless something was half-written here (a torn header).
        for (uint32_t i = pos; i < pos + HEADER; i++) if (buf[i] != 0xFF) { torn = true; break; }
        break;
      }
      if (h.magic != MAGIC || h.len == 0 || h.len > MAX_PAYLOAD || pos + HEADER + h.len > SECTOR ||
          record_crc(h.seq, h.len, &buf[pos + HEADER]) != h.crc) {
        torn = true;   // garbage or a record cut short: nothing after it in this sector is trusted
        break;
      }
      has = true;
      last_seq = h.seq;
      if (h.state == PENDING) found.push_back({base + pos, h.len, h.seq});
      pos += HEADER + padded(h.len);
    }
    if (has && (!any || (int32_t) (last_seq - best_seq) > 0)) {
      any = true;
      best_seq = last_seq;
      best_end = base + pos;
      best_torn = torn;
    }
  }
  std::sort(found.begin(), found.end(), [](const Entry &a, const Entry &b) { return (int32_t) (a.seq - b.seq) < 0; });
  pending_.assign(found.begin(), found.end());
  if (any) {
    next_seq_ = best_seq + 1;
    write_off_ = best_end;
    // Carry on in the newest sector only if it ended cleanly in erased space.
    sector_open_ = !best_torn && best_end % SECTOR != 0;
    if (!sector_open_ && best_end % SECTOR != 0) write_off_ = (best_end / SECTOR + 1) * SECTOR;
    if (write_off_ >= io_.size()) write_off_ = 0;
  } else {
    next_seq_ = 1;
    write_off_ = 0;
    sector_open_ = false;
  }
  return true;
}

bool FlashRing::start_sector_(uint32_t sector) {
  const uint32_t base = sector * SECTOR;
  uint32_t lost = 0;
  while (!pending_.empty()) {
    // Pending records are in seq order, which is ring order: any in this sector are at the front.
    auto it = std::find_if(pending_.begin(), pending_.end(), [&](const Entry &e) { return e.off / SECTOR == sector; });
    if (it == pending_.end()) break;
    pending_.erase(it);
    lost++;
  }
  dropped_ += lost;
  if (!io_.erase_sector(base)) return false;
  write_off_ = base;
  sector_open_ = true;
  return true;
}

bool FlashRing::push(const std::string &payload) {
  if (payload.empty() || payload.size() > MAX_PAYLOAD) { dropped_++; return false; }
  const uint32_t need = HEADER + padded(payload.size());
  if (!sector_open_ || write_off_ % SECTOR + need > SECTOR) {
    // Not open: write_off_ is at the start of the next sector to use. Open but full: move on to the next one.
    const uint32_t sectors = io_.size() / SECTOR;
    const uint32_t sector = (write_off_ / SECTOR + (sector_open_ ? 1 : 0)) % sectors;
    if (!start_sector_(sector)) { dropped_++; sector_open_ = false; write_off_ = (sector + 1) % sectors * SECTOR; return false; }
  }
  Header h;
  h.magic = MAGIC;
  h.len = (uint16_t) payload.size();
  h.seq = next_seq_;
  h.crc = record_crc(h.seq, h.len, (const uint8_t *) payload.data());
  h.state = PENDING;
  std::vector<uint8_t> rec(need, 0xFF);
  memcpy(rec.data(), &h, HEADER);
  memcpy(rec.data() + HEADER, payload.data(), payload.size());
  if (!io_.write(write_off_, rec.data(), rec.size())) {
    sector_open_ = false;   // don't trust the rest of this sector
    write_off_ = (write_off_ / SECTOR + 1) * SECTOR % io_.size();
    dropped_++;
    return false;
  }
  pending_.push_back({write_off_, h.len, h.seq});
  next_seq_++;
  write_off_ += need;
  if (write_off_ % SECTOR == 0) {
    sector_open_ = false;
    if (write_off_ >= io_.size()) write_off_ = 0;
  }
  return true;
}

bool FlashRing::front(std::string &out) {
  while (!pending_.empty()) {
    const Entry &e = pending_.front();
    out.resize(e.len);
    if (io_.read(e.off + HEADER, &out[0], e.len)) return true;
    pending_.pop_front();   // unreadable: skip it
    dropped_++;
  }
  return false;
}

void FlashRing::pop() {
  if (pending_.empty()) return;
  const uint32_t sent = 0;
  io_.write(pending_.front().off + 12, &sent, 4);
  pending_.pop_front();
}

}  // namespace presence
