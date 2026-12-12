#pragma once
// Which pins have something on them? Reads every free GPIO twice with the radar UART off: once with the
// internal pull-down, once with the internal pull-up (~45k each). Logs "PULLSCAN pin:DU" where D/U are the
// levels read. 00 = tied to ground, 11 = tied/pulled high (e.g. a 10k pull-up), 01 = nothing connected.
#include "driver/gpio.h"
#include "esp_rom_sys.h"
static const int PU_PINS[] = {2,4,5,12,13,14,15,16,17,18,19,21,22,23,25,26,27,32,33};
static void pu_report() {
  char out[300]; int n = snprintf(out, sizeof(out), "PULLSCAN");
  for (int p : PU_PINS) {
    gpio_num_t g = (gpio_num_t) p;
    gpio_reset_pin(g);
    gpio_set_direction(g, GPIO_MODE_INPUT);
    gpio_set_pull_mode(g, GPIO_PULLDOWN_ONLY); esp_rom_delay_us(2000); int d = gpio_get_level(g);
    gpio_set_pull_mode(g, GPIO_PULLUP_ONLY);   esp_rom_delay_us(2000); int u = gpio_get_level(g);
    gpio_set_pull_mode(g, GPIO_FLOATING);
    n += snprintf(out + n, sizeof(out) - n, " %d:%d%d", p, d, u);
  }
  ESP_LOGI("pullscan", "%s", out);
}
