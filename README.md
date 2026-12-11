# TheLab.ms: Smart Makerspace Occupancy & Presence Analytics Platform

Schematic files, assembaly, and opperation instructions for the Knock Knock EPICS project.

## BOM Per Module:
- 1x PCB and its associated compoenents (Listed in KiCad PCB schematics)
- 100g ASA fillament
- 1x Inland ESP32-WROOM Core Board
- 1x XT60H-M -> power connector
- 1x 6-25v battery
- 1x M-M JST SH 1×4-pin, 1.25 mm connector (https://www.adafruit.com/product/4924?srsltid=AY6E963ZxxsMoXqOxQteJleRJMES_RB09FJ-vIYJPoMwLq4rUlmmII-L)
- 1x Ai-Thinker RD-03D
- 4x M3 x 8mm screws (Housing)
- 4x M5 x 12mm screws (Mounting)
- (Optional) 1x MicroSD Card

## Setting Up a Module

1. Print encloser and mounting using ASA and provided files
2. Order a PCB assembaly from JLCPCB from files provided
   1. Go to JLCPCB and go to the PCB quote page
   2. Add Gerber files
   3. Enable PCBA near the bottom and select confirm
   4. Upload BOM and CPL files
   5. Verify components are on pads and confirm for ordering
4. Flash code to Inland ESP32 module from files provided
5. Install Inland ESP32 module and MicroSD (optional)
6. Connect the Ai-Thinker RD-03D to the PCB using the M-M 1×4-pin 1.25 mm connector
7. Place PCB inside fitted space within the enclosure
8. Slot the Ai-Thinker RD-03D through the opening in the cover
9. Mount mounting in desired location using M5 screws
10. Connect PCB to Battery using the XT60H-M
11. Use the M3 screws to secure Housing cover
12. Place housing into the mount and adjust as needed

## Opperating the Interface

- 

### Notes:
- ESP32 pins on PCB are 19 2.54mm pins per side, 23mm appart
- Power input must be between 6 volts and 25 volts
- Pin connections and orientation of the ESP32 are noted on back of PCB
