#pragma once
// Finds which GPIO is wired to the RD-03D's RX: sends "enable config" (FF 00) from each candidate pin and
// looks for the radar's ACK (FD FC FB FA .. FF 01 ..) on GPIO19. Then ends config mode again.
#include "driver/uart.h"
#include "driver/gpio.h"
#include <cstdio>
#include "esp_timer.h"
#include <string>
static const int TP_RX = 19;
static const int TP_CAND[] = {16, 17, 4, 13, 14, 21, 22, 25, 26, 27, 32, 33, 2, 15, 12, 0, 5, 18, 23};
static const uart_port_t TP_U = UART_NUM_2;
static void tp_setup() {
  uart_config_t c = {};
  c.baud_rate = 256000; c.data_bits = UART_DATA_8_BITS; c.parity = UART_PARITY_DISABLE;
  c.stop_bits = UART_STOP_BITS_1; c.flow_ctrl = UART_HW_FLOWCTRL_DISABLE; c.source_clk = UART_SCLK_DEFAULT;
  uart_driver_install(TP_U, 2048, 0, 0, nullptr, 0);
  uart_param_config(TP_U, &c);
}
static void tp_send(const uint8_t *cmd, size_t n) { uart_write_bytes(TP_U, (const char *) cmd, n); uart_wait_tx_done(TP_U, pdMS_TO_TICKS(50)); }
static int tp_find_ack(uint16_t word) {   // returns status byte, -2 = some reply header but not this ACK, -1 = none
  uint8_t buf[1024]; int n = 0; int64_t until = esp_timer_get_time() + 350000;
  while (n < (int) sizeof(buf) && esp_timer_get_time() < until) {
    int r = uart_read_bytes(TP_U, buf + n, sizeof(buf) - n, pdMS_TO_TICKS(20)); if (r > 0) n += r;
  }
  int res = -1;
  for (int i = 0; i + 3 < n; i++)
    if (buf[i] == 0xFD && buf[i+1] == 0xFC && buf[i+2] == 0xFB && buf[i+3] == 0xFA) {
      char hex[80]; int k = 0; for (int j = i; j < n && j < i + 18; j++) k += snprintf(hex + k, sizeof(hex) - k, "%02X ", buf[j]);
      printf("TXPROBE     reply: %s\n", hex);
      if (i + 9 < n && buf[i+6] == (word & 0xFF) && buf[i+7] == ((word >> 8) | 0x01)) return buf[i+8] | (buf[i+9] << 8);
      res = -2;
    }
  return res;
}
static void tp_sweep() {
  static const uint8_t EN[]  = {0xFD,0xFC,0xFB,0xFA, 0x04,0x00, 0xFF,0x00, 0x01,0x00, 0x04,0x03,0x02,0x01};
  static const uint8_t END[] = {0xFD,0xFC,0xFB,0xFA, 0x02,0x00, 0xFE,0x00, 0x04,0x03,0x02,0x01};
  static const uint8_t MULTI[] = {0xFD,0xFC,0xFB,0xFA, 0x02,0x00, 0x90,0x00, 0x04,0x03,0x02,0x01};
  std::string found;
  for (int p : TP_CAND) {
    printf("TXPROBE try GPIO%d\n", p); fflush(stdout);
    uart_set_pin(TP_U, p, TP_RX, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    vTaskDelay(pdMS_TO_TICKS(20));
    uart_flush_input(TP_U);
    size_t pending = 0; uart_get_buffered_data_len(TP_U, &pending);
    tp_send(EN, sizeof(EN));
    int st = tp_find_ack(0x00FF);
    printf("TXPROBE   GPIO%d sent, ack=%d\n", p, st); fflush(stdout);
    if (st >= 0) {
      tp_send(END, sizeof(END)); tp_find_ack(0x00FE);
      uart_flush_input(TP_U);
      tp_send(MULTI, sizeof(MULTI)); int ms = tp_find_ack(0x0090);
      char b[96]; snprintf(b, sizeof(b), " GPIO%d(config ack status %d, multi ack %d)", p, st, ms); found += b;
    }
    gpio_reset_pin((gpio_num_t) p);
  }
  printf("TXPROBE radar RX is on:%s\n", found.empty() ? " NONE (no pin got an ACK)" : found.c_str());
  fflush(stdout);
}
// Runs the sweep every 5 s in its own task so ESPHome's loop (and its watchdog) never waits on it.
static void tp_task(void *) { printf("TXPROBE task started\n"); for (;;) { tp_sweep(); vTaskDelay(pdMS_TO_TICKS(5000)); } }
static void tp_start() { tp_setup(); xTaskCreate(tp_task, "txprobe", 6144, nullptr, 1, nullptr); }
