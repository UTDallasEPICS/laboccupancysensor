"""Ring log of raw radar frames in the `rawlog` flash partition, downloadable at /rawlog.bin."""

import esphome.codegen as cg
from esphome.components import web_server_base
from esphome.components.web_server_base import CONF_WEB_SERVER_BASE_ID
import esphome.config_validation as cv
from esphome.const import CONF_ID

DEPENDENCIES = ["esp32", "wifi"]
AUTO_LOAD = ["web_server_base"]

CONF_MIN_INTERVAL = "min_interval"
CONF_EMPTY_HEARTBEAT = "empty_heartbeat"

rawlog_ns = cg.esphome_ns.namespace("rawlog")
RawLog = rawlog_ns.class_("RawLog", cg.Component)

CONFIG_SCHEMA = cv.Schema(
    {
        cv.GenerateID(): cv.declare_id(RawLog),
        cv.GenerateID(CONF_WEB_SERVER_BASE_ID): cv.use_id(web_server_base.WebServerBase),
        # Frames with targets closer together than this are dropped (radar sends ~10/s).
        cv.Optional(CONF_MIN_INTERVAL, default="150ms"): cv.positive_time_period_milliseconds,
        # While nobody is in view, one empty frame this often proves the sensor was still running.
        cv.Optional(CONF_EMPTY_HEARTBEAT, default="10s"): cv.positive_time_period_milliseconds,
    }
).extend(cv.COMPONENT_SCHEMA)


async def to_code(config):
    base = await cg.get_variable(config[CONF_WEB_SERVER_BASE_ID])
    var = cg.new_Pvariable(config[CONF_ID], base)
    await cg.register_component(var, config)
    cg.add(var.set_min_interval(config[CONF_MIN_INTERVAL].total_milliseconds))
    cg.add(var.set_empty_heartbeat(config[CONF_EMPTY_HEARTBEAT].total_milliseconds))
