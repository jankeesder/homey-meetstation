Meetstation brings your own ESPHome weather stations into Homey. Every station sends its measurements over MQTT; the app picks them up and shows temperature, humidity, dew point, air pressure (sea level and at the station), light level, battery voltage and percentage, panel voltage, charging and WiFi signal as a device, with Insights for every value. Each station only gets the values of the sensors it has.

From the temperature the app also keeps today's and yesterday's lowest and highest temperature, the day type by the KNMI definitions (frost, ice, warm, summer, tropical day) and heat waves, and in the evening it warns for night frost in the coming night.

The app knows when a station sleeps and when it is overdue: if nothing arrives for three measuring intervals, the device is marked unavailable. With the Flow card "Update mode" you keep a station awake so you can update it over WiFi.

Set the address of your MQTT broker in the app settings first.
