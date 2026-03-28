#!/usr/bin/with-contenv bashio

CONFIG_PATH=/data/options.json
SLIDE_PASSWORDS=$(jq -c '.slide_passwords // []' $CONFIG_PATH)
POLL_INTERVAL=$(jq -r '.poll_interval' $CONFIG_PATH)
API_PORT=$(jq -r '.api_port' $CONFIG_PATH)

# MQTT: use manual config if provided, otherwise auto-detect from HA services
MQTT_HOST=$(jq -r '.mqtt_host // ""' $CONFIG_PATH)
MQTT_PORT=$(jq -r '.mqtt_port // 1883' $CONFIG_PATH)
MQTT_USERNAME=$(jq -r '.mqtt_username // ""' $CONFIG_PATH)
MQTT_PASSWORD=$(jq -r '.mqtt_password // ""' $CONFIG_PATH)

if [ -z "$MQTT_HOST" ] && bashio::services.available "mqtt"; then
    MQTT_HOST=$(bashio::services "mqtt" "host")
    MQTT_PORT=$(bashio::services "mqtt" "port")
    MQTT_USERNAME=$(bashio::services "mqtt" "username")
    MQTT_PASSWORD=$(bashio::services "mqtt" "password")
    bashio::log.info "Auto-detected MQTT broker at ${MQTT_HOST}:${MQTT_PORT}"
fi

export SLIDE_PASSWORDS="$SLIDE_PASSWORDS"
export POLL_INTERVAL
export API_PORT
export MQTT_HOST
export MQTT_PORT
export MQTT_USERNAME
export MQTT_PASSWORD
export DEBUG=true

exec node /app/index.js
