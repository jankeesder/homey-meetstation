# Meetstation (nl.meetstation)

Homey-app (SDK 3) die de ESPHome-meetstations via MQTT als apparaat in Homey zet.

## Installeren

```bash
cd ~/homey-apps/nl.meetstation
npm install
homey select            # kies "Thuis" (staat al goed)
homey app install
```

`npm test` draait de unit-tests van `lib/meetstation.js`, `lib/capabilities.js` en `lib/forecast.js`.

## Instellingen

Homey → Instellingen → Apps → Meetstation → Configureren:

| Veld | Standaard |
|---|---|
| Broker-adres | 10.0.4.99 |
| Poort | 1883 |
| Gebruikersnaam / wachtwoord | uit de app MQTT Server |

Na **Opslaan** maakt de app opnieuw verbinding. Onder **Status** zie je of hij verbonden is en welke stations hij ziet.

## Een station toevoegen

1. Het station moet minstens één keer iets op `<naam>/modus` of `<naam>/sensor/…/state` hebben gestuurd. Die berichten zijn retained, dus dat is meestal al zo.
2. Homey → Apparaten → **+** → Meetstation → Meetstation.
3. Kies een of meer stations uit de lijst. Elk station wordt één apparaat (`data: { naam }`).
4. Het apparaat krijgt alleen de waarden van de topics die het station stuurt (zie hieronder). Een instelling "soort station" (mini of v1.2) is er niet: de app leert het uit de topics.

## Wat het apparaat doet

### Alleen de sensoren die er zijn

Een station stuurt alleen topics van de sensoren die het heeft. Het apparaat krijgt alleen die waarden, in deze volgorde:

| Topic | Waarde in Homey |
|---|---|
| `<naam>/sensor/temperatuur/state` | Temperatuur (`measure_temperature`) |
| `<naam>/sensor/temperatuur_hygrometer/state` | Temperatuur hygrometer (`measure_temperature.hygrometer`, SHT31) |
| `<naam>/sensor/luchtvochtigheid/state` | Luchtvochtigheid (`measure_humidity`) |
| `<naam>/sensor/dauwpunt/state` | Dauwpunt (`measure_temperature.dauwpunt`) |
| `<naam>/sensor/luchtdruk_zeeniveau/state` | Luchtdruk (zeeniveau) (`measure_pressure`, hoofdwaarde) |
| `<naam>/sensor/luchtdruk/state` | Luchtdruk (station) (`measure_pressure.station`) |
| `<naam>/sensor/lichtsterkte/state` | Lichtsterkte (`measure_luminance`, alleen met GY-30) |
| `<naam>/sensor/accuspanning/state` | Accuspanning (`measure_voltage`) en Accu in % (`measure_battery`, zie hieronder) |
| `<naam>/sensor/paneelspanning/state` | Paneelspanning (`measure_voltage.paneel`, v1.2) |
| `<naam>/binary_sensor/laden/state` | Laden (`meetstation_laden`, `ON`/`OFF`, v1.2) |
| `<naam>/sensor/wifi-signaal/state` | WiFi-signaal (`measure_signal_strength`) |
| `<naam>/modus` | Update modus |

**OTA aan/uit** krijgt elk station, ook als het geen `modus` stuurt (zoals meetstation-1): elk station luistert naar `<naam>/ota_mode`. Zonder modus kan de app niet zien of OTA echt actief is, en geldt voor de beschikbaarheid een interval van 15 minuten.

Daarna komen de afgeleide waarden, alleen als hun invoer er is:

- **Voorspelling en Drukverandering 3 uur:** met luchtdruk (zeeniveau).
- **Kans op mist en Kans op gladheid:** met temperatuur, luchtvochtigheid en dauwpunt.

Alle waarden hebben Insights.

### Sensoren erbij en eraf

- **Erbij:** komt er een topic binnen waarvoor het apparaat nog geen waarde heeft (bijv. later een lichtsensor aangesloten), dan voegt de app die toe. Ook als het eerste bericht `nan` is: de sensor is er dan wel, alleen zonder geldige meting. Een nieuwe waarde komt onderaan het apparaat te staan.
- **Eraf:** de app haalt nooit vanzelf iets weg. Met een waarde verdwijnt ook de Insights-geschiedenis, en een sensor kan even wegvallen. `nan` (sensor faalt) wordt genegeerd.
- **Sensoren opnieuw zoeken:** Homey → het apparaat → instellingen (tandwiel) → **Herstellen**. Het scherm laat eerst zien wat er gebeurt; pas na **Uitvoeren** verandert er iets.
  - Het haalt waarden weg waarvan al 24 uur geen bericht kwam terwijl het station wel meet, met de afgeleide waarden die daarop leunen. Een station dat een dag uit staat, verliest dus niets. Update modus wordt nooit weggehaald.
  - Het wist ook het retained bericht van die sensoren op de broker (zie hieronder). Zonder MQTT-verbinding meldt het welke topics niet gewist zijn.
  - Optioneel (vinkje) zet het de waarden weer in de vaste volgorde. Homey kan een waarde alleen onderaan toevoegen. Daarom maakt de app alles vanaf de eerste verkeerde plek opnieuw aan. De huidige waarde blijft staan, maar **de Insights-geschiedenis van die waarden gaat verloren**. Het scherm toont welke waarden dat zijn.
  - Flows die een weggehaalde of opnieuw aangemaakte waarde gebruiken (bijv. "Temperatuur is veranderd"), kunnen daarna kapot zijn. Kijk ze na.

### Opgeruimde sensoren op de broker

Een retained bericht van een sensor die er niet meer is, blijft op de broker staan. Bij elke herstart van de app zou het de waarde terugbrengen. **Sensoren opnieuw zoeken** wist dat bericht zelf. Met de hand gaat het zo: publiceer een leeg retained bericht op dat topic.

- In Homey met de MQTT Client-app: Flowkaart "Publiceer bericht" met het topic, een leeg bericht en *retain* aan.
- Of vanaf een computer:

  ```bash
  mosquitto_pub -h 10.0.4.99 -u meetstation -P '<wachtwoord>' -r -n -t meetstation-1/sensor/lichtsterkte/state
  ```

Doe dat vóór Sensoren opnieuw zoeken, of laat het herstellen het doen.

### Overige

- **Dauwpunt:** komt van het station (`<naam>/sensor/dauwpunt/state`). De app rekent het niet meer zelf uit.
- **Accu (%):** zie "Accupercentage" hieronder.
- **Beschikbaarheid:** komt er 3 × de meetinterval niets binnen, dan wordt het apparaat "niet beschikbaar" ("Geen gegevens sinds …"). De interval komt uit de Update modus (`Normaal (5 min)`, `Accu vol (1 min)`, `Accu laag (15 min)`; onbekend of `OTA (30 s)` = 15 min).
- **OTA aan/uit** (schakelaar, of de Flowkaart "Zet OTA aan/uit") publiceert `ON`/`OFF` retained met QoS 1 op `<naam>/ota_mode`. Het station leest dat bij de volgende ronde. Daarna meldt de Update modus `OTA (30 s)` en is het station bereikbaar op `<naam>.local`.
- **Oudere apparaten:** een apparaat dat met een oudere versie is toegevoegd, houdt zijn waarden. Ontbrekende waarden komen erbij zodra hun topic binnenkomt. Je hoeft het niet opnieuw toe te voegen.

## Accupercentage

De stations sturen alleen de accuspanning. De app rekent die om naar een percentage (`measure_battery`, met Insights). Elk station heeft één Li-ion-cel (18650). Tussen deze punten rekent de app lineair; het resultaat is afgerond op hele procenten en begrensd op 0–100:

| Accuspanning | Percentage |
|---|---|
| ≥ 4,20 V | 100 % |
| 4,10 V | 90 % |
| 4,00 V | 78 % |
| 3,90 V | 63 % |
| 3,80 V | 40 % |
| 3,70 V | 12 % |
| 3,60 V | 4 % |
| ≤ 3,40 V | 0 % (de 3,3 V-regelaar houdt het niet meer) |

Voorbeelden: 3,94 V → 69 %, 4,05 V → 84 %. De tabel staat als één constante (`BATTERY_CURVE`) in `lib/battery.js` en is daar bij te stellen.

- **Ruis:** de ADC van de ESP32-C3 schommelt per meting ±0,02 V; tussen 3,7 en 3,9 V is dat ±5 %. De app neemt daarom het gemiddelde van de laatste 3 geldige metingen (`nan` telt niet mee). Dat gemiddelde staat alleen in het geheugen en begint na een herstart van de app opnieuw.
- **Het is een schatting (±10 %).** De tabel geldt voor de rustspanning. De firmware meet vóór de WiFi zendt, dus nagenoeg onbelast. Tijdens laden (zon op het paneel, of Laden = aan bij de v1.2) is de spanning hoger en het percentage te hoog. De app corrigeert dat niet. Het eerlijkste getal zie je 's ochtends vroeg, voordat de zon laadt.
- **Geen accu-alarm meer.** Homey staat niet toe dat een apparaat zowel een percentage (`measure_battery`) als een accu-alarm (`alarm_battery`) heeft. Daarom is het accu-alarm, met zijn instellingen 3,5/3,8 V, weggehaald. Wil je een melding bij een lege accu, maak dan een Flow met "Accu is veranderd" en een voorwaarde op het percentage (bijv. kleiner dan 15 %).
- Homey toont als batterijsoort "Overig": een losse 18650 staat niet in de lijst van Homey.

## Weersvoorspelling

Het station meet alleen; de app maakt de voorspelling, omdat alleen de app de geschiedenis heeft.

- **Drukgeschiedenis:** de app bewaart per apparaat de luchtdruk op zeeniveau van de laatste 7 uur, in de device store, zodat die een herstart overleeft. Hij bewaart hoogstens één meting per minuut.
- **Drukverandering 3 uur:** de nieuwste meting min de meting die het dichtst bij 3 uur eerder ligt (minstens 2,5 uur oud).
  - Dalend: minder dan −1,6 hPa/3 uur.
  - Stijgend: meer dan +1,6 hPa/3 uur.
  - Anders: gelijk.
  - Snel dalend: minder dan −3,0 hPa/3 uur.
- **Voorspelling (Zambretti):** formules zonder windcorrectie, met de luchtdruk begrensd op 950–1050 hPa.
  - Dalend: Z = 127 − 0,12·P (Z 1–9). In de winter (oktober–maart) één stap slechter.
  - Gelijk: Z = 144 − 0,13·P (Z 10–19).
  - Stijgend: Z = 185 − 0,16·P (Z 20–32). In de zomer (april–september) één stap beter.
  - Z wordt een letter A–Z met een van de 26 klassieke Negretti & Zambra-teksten, vertaald naar het Nederlands (bijv. "Mooi, stabiel", "Wisselvallig, later regen", "Onstuimig, veel regen"). Letters en teksten zijn gecontroleerd tegen twee open-source implementaties (3KUdelta/Solar_WiFi_Weather_Station en tfilo/weewx-zambretti). De constanten in de formules verschillen per bron; deze app gebruikt de gangbare 127/144/185-variant.
- **Te weinig gegevens:** tot er een meting van 2,5 uur oud is, toont het apparaat "Nog te weinig gegevens".
- **Kans op mist/dauw:** T − Td ≤ 2 °C en luchtvochtigheid ≥ 90 %.
- **Kans op gladheid/rijp:** T ≤ 1 °C en (T − Td ≤ 2 °C of Td ≤ 0 °C).

**Hoe goed is het?** Zambretti is een eenvoudige lokale verwachting voor ongeveer 6–12 uur vooruit. Volgens de meeste bronnen klopt hij in ongeveer 70–80 % van de gevallen, en minder goed bij buien. Wind, neerslagradar en weermodellen gebruikt hij niet. De officiële verwachting blijft het KNMI-apparaat in Homey.

## Flowkaarten

| Soort | Kaart | Token |
|---|---|---|
| Trigger | Update modus is veranderd | `modus` |
| Trigger | Voorspelling is veranderd | `tekst` |
| Trigger | Luchtdruk daalt snel (< −3,0 hPa/3 uur) | `drukverandering` (hPa/3 uur) |
| Trigger | Kans op gladheid begint | – |
| Trigger | Kans op mist begint | – |
| Voorwaarde | Voorspelling is (niet) … (keuze uit de 26 teksten) | – |
| Voorwaarde | OTA staat aan/uit | – |
| Actie | Zet OTA aan/uit | – |

De standaardkaarten (temperatuur veranderd, accu veranderd enz.) komen er vanzelf bij.

De MQTT Client-app met de advanced flow "Meetstation-mini MQTT.V01" blijft los hiervan bestaan.
