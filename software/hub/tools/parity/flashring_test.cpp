// Host test for presence::FlashRing (the unit's upload queue in flash) against a simulated NOR flash that can
// lose power in the middle of any write or erase. Prints "OK <stats>" or "FAIL <reason>" and exits non-zero.
//   flashring_test [trials]
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <random>
#include <set>
#include <string>
#include <vector>

#include "flash_ring.h"

using presence::FlashRing;

// NOR flash: write ANDs bits in, erase sets a sector to 0xFF. After `budget` bytes of writes/erases the power
// "goes": the operation in progress stops partway (an erase leaves random bits) and everything after fails.
struct Nor : presence::FlashIO {
  std::vector<uint8_t> mem;
  long budget = -1;   // -1 = unlimited
  bool dead = false;
  std::mt19937 *rng;
  Nor(uint32_t bytes, std::mt19937 *r) : mem(bytes, 0x00), rng(r) {}   // starts as garbage-ish: all zero
  uint32_t size() const override { return mem.size(); }
  bool read(uint32_t off, void *dst, size_t n) override {
    if (dead || off + n > mem.size()) return false;
    memcpy(dst, &mem[off], n);
    return true;
  }
  bool write(uint32_t off, const void *src, size_t n) override {
    if (dead || off + n > mem.size()) return false;
    const uint8_t *s = (const uint8_t *) src;
    for (size_t i = 0; i < n; i++) {
      if (budget == 0) { dead = true; return false; }
      if (budget > 0) budget--;
      mem[off + i] &= s[i];
    }
    return true;
  }
  bool erase_sector(uint32_t off) override {
    if (dead) return false;
    if (budget >= 0 && budget < (long) FlashRing::SECTOR) {
      for (uint32_t i = 0; i < FlashRing::SECTOR; i++) mem[off + i] = (*rng)() & 0xFF;   // half-erased
      dead = true;
      return false;
    }
    if (budget > 0) budget -= FlashRing::SECTOR;
    memset(&mem[off], 0xFF, FlashRing::SECTOR);
    return true;
  }
};

static std::vector<std::string> contents(Nor &nor) {
  // Read every pending record by walking a copy of the queue: pop on a scratch copy of the flash.
  Nor copy = nor;
  copy.budget = -1;
  copy.dead = false;
  FlashRing r2(copy);
  r2.init();
  std::vector<std::string> out;
  std::string s;
  while (r2.front(s)) { out.push_back(s); r2.pop(); }
  return out;
}

static std::string payload(std::mt19937 &rng, int id) {
  std::uniform_int_distribution<int> len(1, 1800);
  std::string s = "#" + std::to_string(id) + ":";
  int n = len(rng);
  while ((int) s.size() < n) s += (char) ('a' + rng() % 26);
  return s;
}

static int fail(const char *why, int trial) { printf("FAIL trial %d: %s\n", trial, why); return 1; }

int main(int argc, char **argv) {
  const int trials = argc > 1 ? atoi(argv[1]) : 300;
  long cuts = 0, pushes = 0, pops = 0, drops = 0, reboots = 0;
  for (int trial = 0; trial < trials; trial++) {
    std::mt19937 rng(1234 + trial);
    Nor nor(FlashRing::SECTOR * (3 + trial % 6), &rng);
    std::deque<std::string> model;
    int id = 0;
    auto ring = std::make_unique<FlashRing>(nor);
    if (!ring->init()) return fail("init on fresh flash", trial);
    for (int step = 0; step < 400; step++) {
      // Now and then, arm a power cut somewhere in the next operations.
      if (rng() % 25 == 0) nor.budget = rng() % 6000;
      const bool do_push = model.empty() || rng() % 3 != 0;
      std::set<std::string> may_lead;   // may still appear at the front after a cut (dropped or being sent)
      std::string in_flight;            // may appear at the end after a cut (being written)
      if (do_push) {
        std::string p = payload(rng, id++);
        uint32_t before = ring->dropped();
        bool ok = ring->push(p);
        uint32_t lost = ring->dropped() - before - (ok ? 0 : 1);
        for (uint32_t i = 0; i < lost; i++) { may_lead.insert(model.front()); model.pop_front(); drops++; }
        if (ok) { model.push_back(p); pushes++; } else in_flight = p;
        if (!ok && !nor.dead) return fail("push failed without a power cut", trial);
      } else {
        std::string f;
        if (!ring->front(f)) {
          if (!nor.dead) return fail("front() empty but model is not", trial);
        } else {
          if (f != model.front()) return fail("front() is not the oldest batch", trial);
          ring->pop();
          may_lead.insert(model.front());
          model.pop_front();
          pops++;
        }
      }
      const bool cut = nor.dead;
      if (cut || rng() % 40 == 0) {
        // Reboot: power back on, rebuild the queue from flash.
        if (cut) cuts++;
        reboots++;
        nor.dead = false;
        nor.budget = -1;
        ring = std::make_unique<FlashRing>(nor);
        if (!ring->init()) return fail("init after reboot", trial);
        std::vector<std::string> got = contents(nor);
        size_t a = 0, b = got.size();
        if (!cut) may_lead.clear(), in_flight.clear();
        while (a < b && may_lead.count(got[a])) a++;
        // The batch being written when the power went may have made it (e.g. only its 0xFF padding was missing).
        const bool landed = !in_flight.empty() && b > a && got[b - 1] == in_flight;
        if (landed) b--;
        std::deque<std::string> rest(got.begin() + a, got.begin() + b);
        if (rest != model) {
          char why[160];
          snprintf(why, sizeof(why), "after reboot (cut=%d, op=%s) queue has %zu batches, expected %zu", cut, do_push ? "push" : "pop", rest.size(), model.size());
          if (getenv("FRT_DEBUG")) {
            auto tag = [](const std::string &x) { return x.substr(0, x.find(':')); };
            fprintf(stderr, "flash:");
            for (auto &g : got) fprintf(stderr, " %s", tag(g).c_str());
            fprintf(stderr, "\nmodel:");
            for (auto &m : model) fprintf(stderr, " %s", tag(m).c_str());
            fprintf(stderr, "\nmay_lead:");
            for (auto &m : may_lead) fprintf(stderr, " %s", tag(m).c_str());
            fprintf(stderr, "\nin_flight: %s  sectors=%u\n", tag(in_flight).c_str(), nor.size() / FlashRing::SECTOR);
          }
          return fail(why, trial);
        }
        // Resurrected leaders and a landed in-flight batch are real pending records: the model follows the flash.
        for (size_t i = a; i-- > 0;) model.push_front(got[i]);
        if (landed) model.push_back(in_flight);
      } else {
        if (ring->size() != model.size()) return fail("size() differs from model", trial);
      }
    }
  }
  printf("OK trials=%d pushes=%ld pops=%ld dropped=%ld reboots=%ld power_cuts=%ld\n", trials, pushes, pops, drops, reboots, cuts);
  return 0;
}
