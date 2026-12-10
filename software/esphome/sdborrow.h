#pragma once
// Can the SD card work on this board without hardware changes? J1 is mirrored, so the card ended up on
// CLK=GPIO17, DAT0/MISO=GPIO16, CS=GPIO5 and CMD/MOSI=GPIO7, which is the ESP32's own flash data line (SD0).
// The flash chip only drives GPIO7 while its CS (GPIO11) is low, so: pause all flash access (the same guard
// the ESP32 uses when it writes its own flash), switch GPIO7 to a plain output, talk to the card bit-banged,
// put GPIO7 back, resume. Everything inside a window runs from IRAM and touches only DRAM.
// Read-only: starts the card and reads its CSD and sector 0. Logs "SDBORROW ...".
#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "esp_private/spi_flash_os.h"
#include "soc/gpio_reg.h"
#include "soc/gpio_sig_map.h"
#include "soc/io_mux_reg.h"

#define SB_REG(a) (*(volatile uint32_t *) (a))
#define SB_CLK 17
#define SB_MISO 16
#define SB_CS 5
#define SB_MOSI 7
static DRAM_ATTR const spi_flash_guard_funcs_t *sb_guard;
static DRAM_ATTR uint32_t sb_mux_saved, sb_sel_saved, sb_en_saved;
static DRAM_ATTR int sb_slow = 1;
static DRAM_ATTR uint8_t sb_buf[520];
static DRAM_ATTR uint8_t sb_r1, sb_extra[4];

static inline void IRAM_ATTR sb_set(int pin, int v) { SB_REG(v ? GPIO_OUT_W1TS_REG : GPIO_OUT_W1TC_REG) = 1u << pin; }
static inline void IRAM_ATTR sb_delay() {
  if (sb_slow) esp_rom_delay_us(2);              // ~200 kHz while the card starts up (it must be < 400 kHz)
  else for (volatile int i = 0; i < 2; i++) {}
}
static uint8_t IRAM_ATTR sb_xfer(uint8_t o) {
  uint8_t in = 0;
  for (int b = 7; b >= 0; b--) {
    sb_set(SB_MOSI, (o >> b) & 1);
    sb_delay();
    sb_set(SB_CLK, 1);
    in = (in << 1) | ((SB_REG(GPIO_IN_REG) >> SB_MISO) & 1);
    sb_delay();
    sb_set(SB_CLK, 0);
  }
  return in;
}
static void IRAM_ATTR sb_begin() {
  sb_guard->start();                             // flash idle, its CS high: it has let go of GPIO7
  sb_mux_saved = SB_REG(PERIPHS_IO_MUX_SD_DATA0_U);
  sb_sel_saved = SB_REG(GPIO_FUNC7_OUT_SEL_CFG_REG);
  sb_en_saved = SB_REG(GPIO_ENABLE_REG) & (1u << SB_MOSI);
  SB_REG(GPIO_FUNC7_OUT_SEL_CFG_REG) = SIG_GPIO_OUT_IDX;
  SB_REG(GPIO_OUT_W1TS_REG) = 1u << SB_MOSI;
  SB_REG(PERIPHS_IO_MUX_SD_DATA0_U) = (sb_mux_saved & ~(MCU_SEL << MCU_SEL_S)) | (FUNC_SD_DATA0_GPIO7 << MCU_SEL_S);
  SB_REG(GPIO_ENABLE_W1TS_REG) = 1u << SB_MOSI;
}
static void IRAM_ATTR sb_end() {
  sb_set(SB_CS, 1);
  sb_xfer(0xFF);
  if (!sb_en_saved) SB_REG(GPIO_ENABLE_W1TC_REG) = 1u << SB_MOSI;
  SB_REG(PERIPHS_IO_MUX_SD_DATA0_U) = sb_mux_saved;
  SB_REG(GPIO_FUNC7_OUT_SEL_CFG_REG) = sb_sel_saved;
  sb_guard->end();
}
static uint8_t IRAM_ATTR sb_cmd(uint8_t c, uint32_t arg, uint8_t crc) {
  sb_set(SB_CS, 0);
  sb_xfer(0xFF);
  sb_xfer(0x40 | c);
  sb_xfer(arg >> 24); sb_xfer(arg >> 16); sb_xfer(arg >> 8); sb_xfer(arg);
  sb_xfer(crc);
  uint8_t r = 0xFF;
  for (int i = 0; i < 10 && (r & 0x80); i++) r = sb_xfer(0xFF);
  return r;
}
static void IRAM_ATTR sb_t_wake() {              // >= 74 clocks with CS and CMD high
  sb_begin();
  sb_set(SB_CS, 1);
  for (int i = 0; i < 10; i++) sb_xfer(0xFF);
  sb_end();
}
static void IRAM_ATTR sb_t_cmd(uint8_t c, uint32_t arg, uint8_t crc, int extra) {
  sb_begin();
  sb_r1 = sb_cmd(c, arg, crc);
  for (int i = 0; i < extra; i++) sb_extra[i] = sb_xfer(0xFF);
  sb_end();
}
static void IRAM_ATTR sb_t_acmd41() {
  sb_begin();
  sb_cmd(55, 0, 0x65);
  sb_r1 = sb_cmd(41, 0x40000000, 0x77);
  sb_end();
}
static void IRAM_ATTR sb_t_read(uint8_t c, uint32_t arg, int n) {
  sb_begin();
  sb_r1 = sb_cmd(c, arg, 0x01);
  uint8_t tok = 0xFF;
  if (sb_r1 == 0) {
    for (int i = 0; i < 4000 && tok == 0xFF; i++) tok = sb_xfer(0xFF);
    if (tok == 0xFE) for (int i = 0; i < n + 2; i++) sb_buf[i] = sb_xfer(0xFF);
  }
  sb_extra[0] = tok;
  sb_end();
}

static void sb_run() {
  sb_slow = 1;
  sb_t_wake();
  sb_t_cmd(0, 0, 0x95, 0);
  ESP_LOGI("sdborrow", "SDBORROW CMD0 (reset) r1=%02X (01 = card answered)", sb_r1);
  if (sb_r1 != 0x01) { ESP_LOGI("sdborrow", "SDBORROW no answer: the card can't hear us on GPIO7 (or no card)"); return; }
  sb_t_cmd(8, 0x1AA, 0x87, 4);
  ESP_LOGI("sdborrow", "SDBORROW CMD8 r1=%02X echo=%02X%02X%02X%02X (01 / 000001AA = SD v2)", sb_r1, sb_extra[0], sb_extra[1], sb_extra[2], sb_extra[3]);
  int tries = 0;
  for (; tries < 200; tries++) { sb_t_acmd41(); if (sb_r1 == 0) break; vTaskDelay(pdMS_TO_TICKS(10)); }
  ESP_LOGI("sdborrow", "SDBORROW ACMD41 (init) r1=%02X after %d tries (00 = ready)", sb_r1, tries + 1);
  if (sb_r1 != 0) return;
  sb_t_cmd(58, 0, 0xFD, 4);
  ESP_LOGI("sdborrow", "SDBORROW CMD58 OCR=%02X%02X%02X%02X %s", sb_extra[0], sb_extra[1], sb_extra[2], sb_extra[3], (sb_extra[0] & 0x40) ? "SDHC/SDXC" : "SDSC");
  sb_slow = 0;
  sb_t_read(9, 0, 16);
  if (sb_extra[0] == 0xFE && (sb_buf[0] >> 6) == 1) {
    uint32_t csize = ((uint32_t) (sb_buf[7] & 0x3F) << 16) | (sb_buf[8] << 8) | sb_buf[9];
    ESP_LOGI("sdborrow", "SDBORROW CSD ok: card is %.1f GB", (csize + 1) * 512.0 / 1024 / 1024);
  } else ESP_LOGI("sdborrow", "SDBORROW CSD r1=%02X token=%02X", sb_r1, sb_extra[0]);
  int64_t t0 = esp_timer_get_time();
  sb_t_read(17, 0, 512);
  int64_t dt = esp_timer_get_time() - t0;
  ESP_LOGI("sdborrow", "SDBORROW sector 0: r1=%02X token=%02X signature=%02X%02X (55AA = valid) type=%02X, %lld us with flash paused",
           sb_r1, sb_extra[0], sb_buf[510], sb_buf[511], sb_buf[0x1C2], (long long) dt);
}
static void sb_task(void *) {
  vTaskDelay(pdMS_TO_TICKS(3000));
  sb_guard = spi_flash_guard_get();
  gpio_reset_pin((gpio_num_t) SB_CLK); gpio_set_direction((gpio_num_t) SB_CLK, GPIO_MODE_OUTPUT); gpio_set_level((gpio_num_t) SB_CLK, 0);
  gpio_reset_pin((gpio_num_t) SB_CS); gpio_set_direction((gpio_num_t) SB_CS, GPIO_MODE_OUTPUT); gpio_set_level((gpio_num_t) SB_CS, 1);
  gpio_reset_pin((gpio_num_t) SB_MISO); gpio_set_direction((gpio_num_t) SB_MISO, GPIO_MODE_INPUT); gpio_set_pull_mode((gpio_num_t) SB_MISO, GPIO_PULLUP_ONLY);
  for (;;) {
    ESP_LOGI("sdborrow", "SDBORROW ---- try");
    sb_run();
    vTaskDelay(pdMS_TO_TICKS(8000));
  }
}
static void sb_start() { xTaskCreate(sb_task, "sdborrow", 4096, nullptr, 5, nullptr); }
