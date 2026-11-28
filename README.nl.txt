Meetstation zet je eigen ESPHome-weerstations in Homey. Elk station stuurt zijn metingen via MQTT; de app pikt ze op en toont temperatuur, luchtvochtigheid, dauwpunt, luchtdruk (zeeniveau en op het station), lichtsterkte, accuspanning en -percentage, paneelspanning, laden en WiFi-signaal als apparaat, met Insights voor elke waarde. Elk station krijgt alleen de waarden van de sensoren die het heeft.

Uit de temperatuur houdt de app ook de laagste en hoogste temperatuur van vandaag en gisteren bij, de soort dag volgens het KNMI (vorst-, ijs-, warme, zomerse, tropische dag) en hittegolven, en 's avonds waarschuwt hij voor nachtvorst in de komende nacht.

De app weet wanneer een station slaapt en wanneer het te laat is: komt er drie meetintervallen niets binnen, dan staat het apparaat op niet beschikbaar. Met de Flowkaart "Updatemodus" houd je een station wakker, zodat je het via WiFi kunt updaten.

Stel eerst het adres van je MQTT-broker in bij de app-instellingen.
