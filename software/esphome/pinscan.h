#pragma once
// Counts edges on every free ESP32 GPIO so we can find which pin a UART device transmits on.
#include "driver/gpio.h"
static const int PS_PINS[] = {0,2,4,5,12,13,14,15,16,17,18,19,21,22,23,25,26,27,32,33,34,35,36,39};
static const int PS_N = sizeof(PS_PINS) / sizeof(PS_PINS[0]);
static volatile uint32_t ps_edges[PS_N];
static void IRAM_ATTR ps_isr(void *arg) { ps_edges[(int) (intptr_t) arg]++; }
static void ps_setup() {
  gpio_install_isr_service(0);
  for (int i = 0; i < PS_N; i++) {
    gpio_num_t p = (gpio_num_t) PS_PINS[i];
    gpio_reset_pin(p);
    gpio_set_direction(p, GPIO_MODE_INPUT);
    if (PS_PINS[i] < 34) gpio_set_pull_mode(p, GPIO_PULLDOWN_ONLY);
    gpio_set_intr_type(p, GPIO_INTR_ANYEDGE);
    gpio_isr_handler_add(p, ps_isr, (void *) (intptr_t) i);
  }
}
static void ps_report() {
  char out[400]; int n = snprintf(out, sizeof(out), "PINSCAN");
  for (int i = 0; i < PS_N; i++) {
    uint32_t e = ps_edges[i]; ps_edges[i] = 0;
    n += snprintf(out + n, sizeof(out) - n, " %d:%u/%d", PS_PINS[i], (unsigned) e, gpio_get_level((gpio_num_t) PS_PINS[i]));
  }
  ESP_LOGI("pinscan", "%s", out);
}
