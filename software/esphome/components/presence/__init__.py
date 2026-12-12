"""On-board tracking for a radar unit: runs the hub's tracker (Room + Tracker, ported to C++) on the ESP32 and
uploads what it concludes (Batcher) to the central database. While offline, batches wait on the SD card if one
is configured and mounts, else in the `pqueue` flash partition if the partition table has one, else in RAM.

    presence:
      id: unit
      time_id: sntp_time
      upload_url: https://central.example/api/ingest   # optional; without it batches only go out over USB
      api_key: !secret presence_key                    # sent as "Authorization: Bearer <key>"
      upload_interval: 60s
      serial_batches: true       # also print each batch as a "PBATCH {json}" log line for a hub on USB
      sd_card:                   # optional SPI SD card for the offline queue
        clk_pin: 18
        mosi_pin: 23
        miso_pin: 19
        cs_pin: 5

Feed it radar frames from the UART lambda: id(unit).add_frame(count, xys);
A hub on USB can also push the layout as a "PCONFIG {json}" line; that reads the logger's UART, so leave
improv_serial out (it would take those bytes).
"""

import esphome.codegen as cg
from esphome.components import esp32, time as time_
import esphome.config_validation as cv
from esphome.const import CONF_ID, CONF_TIME_ID

DEPENDENCIES = ["esp32", "network"]
AUTO_LOAD = ["json"]

CONF_UPLOAD_URL = "upload_url"
CONF_CONFIG_URL = "config_url"
CONF_API_KEY = "api_key"
CONF_DNS_SERVER = "dns_server"
CONF_UPLOAD_INTERVAL = "upload_interval"
CONF_SERIAL_BATCHES = "serial_batches"
CONF_BATCH_ITEMS = "batch_items"
CONF_RAM_QUEUE = "ram_queue_size"
CONF_SD_CARD = "sd_card"

presence_ns = cg.esphome_ns.namespace("presence_unit")
PresenceUnit = presence_ns.class_("PresenceUnit", cg.Component)


def _url(value):
    value = cv.string(value)
    if not value.startswith(("http://", "https://")):
        raise cv.Invalid("must start with http:// or https://")
    return value


SD_SCHEMA = cv.Schema(
    {
        cv.Required("clk_pin"): cv.int_range(0, 39),
        cv.Required("mosi_pin"): cv.int_range(0, 39),
        cv.Required("miso_pin"): cv.int_range(0, 39),
        cv.Required("cs_pin"): cv.int_range(0, 39),
    }
)

CONFIG_SCHEMA = cv.Schema(
    {
        cv.GenerateID(): cv.declare_id(PresenceUnit),
        cv.Optional(CONF_TIME_ID): cv.use_id(time_.RealTimeClock),
        cv.Optional(CONF_UPLOAD_URL): _url,
        # Default: the upload URL with /api/ingest replaced by /api/units/<unit>/config
        cv.Optional(CONF_CONFIG_URL): _url,
        cv.Optional(CONF_API_KEY): cv.string,
        # Preferred DNS for uploads (the network's own stays as backup): for campus resolvers that lag or block.
        cv.Optional(CONF_DNS_SERVER): cv.ipv4address,
        cv.Optional(CONF_UPLOAD_INTERVAL, default="60s"): cv.positive_time_period_milliseconds,
        cv.Optional(CONF_SERIAL_BATCHES, default=True): cv.boolean,
        # Records per batch; keep batches under the logger's line buffer when serial_batches is on.
        cv.Optional(CONF_BATCH_ITEMS, default=24): cv.int_range(1, 200),
        cv.Optional(CONF_RAM_QUEUE, default=49152): cv.int_range(4096, 131072),
        cv.Optional(CONF_SD_CARD): SD_SCHEMA,
    }
).extend(cv.COMPONENT_SCHEMA)


async def to_code(config):
    # HTTPS uploads (e.g. through a tunnel) need the CA bundle to verify the server; ESPHome leaves it off.
    from esphome.components.esp32 import add_idf_sdkconfig_option
    add_idf_sdkconfig_option("CONFIG_MBEDTLS_CERTIFICATE_BUNDLE", True)
    add_idf_sdkconfig_option("CONFIG_MBEDTLS_CERTIFICATE_BUNDLE_DEFAULT_FULL", True)
    # ESPHome leaves these out of the IDF build unless a component asks for them.
    for c in ("esp_http_client", "esp-tls", "tcp_transport"):
        esp32.include_builtin_idf_component(c)
    if config.get(CONF_UPLOAD_URL, "").startswith("https://") or config.get(CONF_CONFIG_URL, "").startswith("https://"):
        esp32.require_certificate_bundle()
    var = cg.new_Pvariable(config[CONF_ID])
    await cg.register_component(var, config)
    if CONF_TIME_ID in config:
        cg.add(var.set_time(await cg.get_variable(config[CONF_TIME_ID])))
    if CONF_UPLOAD_URL in config:
        cg.add(var.set_upload_url(config[CONF_UPLOAD_URL]))
    if CONF_CONFIG_URL in config:
        cg.add(var.set_config_url(config[CONF_CONFIG_URL]))
    if CONF_API_KEY in config:
        cg.add(var.set_api_key(config[CONF_API_KEY]))
    if CONF_DNS_SERVER in config:
        cg.add(var.set_dns_server(str(config[CONF_DNS_SERVER])))
    cg.add(var.set_upload_interval(config[CONF_UPLOAD_INTERVAL].total_milliseconds))
    cg.add(var.set_serial_batches(config[CONF_SERIAL_BATCHES]))
    cg.add(var.set_batch_items(config[CONF_BATCH_ITEMS]))
    cg.add(var.set_ram_queue_size(config[CONF_RAM_QUEUE]))
    if CONF_SD_CARD in config:
        sd = config[CONF_SD_CARD]
        cg.add_define("USE_PRESENCE_SD")
        for c in ("fatfs", "sdmmc", "esp_driver_sdspi", "esp_driver_sdmmc", "wear_levelling"):
            esp32.include_builtin_idf_component(c)
        cg.add(var.set_sd_pins(sd["clk_pin"], sd["mosi_pin"], sd["miso_pin"], sd["cs_pin"]))
