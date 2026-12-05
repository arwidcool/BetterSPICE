# MCU peripherals and the MCU language

The `mcu` part runs a program written in our own small language (engine: `crates/bs-engine/src/devices/ext/mcu_lang.rs`
compiles it, `mcu_run.rs` runs it against the pins). This page lists what microcontrollers commonly have, what
BetterSPICE emulates electrically, and the statement for each. Code tab: select the MCU, open **Code**, pick a template.

## Peripherals

| Peripheral | On real MCUs | In BetterSPICE | Statement |
|---|---|---|---|
| GPIO output | push-pull or open-drain, 10-40 Ω, 4-25 mA | Norton drive from the chip's own VDD / GND pins behind `rout` (25 Ω), edge time `tr` (10 ns); open-drain only pulls low; warns above `imax` (25 mA) for 10 µs, and names a short when the pin sits at the opposite level | `pin LED out`, `pin X out opendrain`, `pin CS out high`; `LED on` / `off` / `toggle`, `LED = x` |
| GPIO input | CMOS levels 0.3 / 0.7 VDD, Schmitt, internal pull-up / pull-down 30-50 kΩ | levels 0.3 / 0.7 of the actual VDD with hysteresis; `pullup` / `pulldown` are `r_pull` (40 kΩ) resistors; every digital pin without a pull has a 1 GΩ keeper to VDD, so an open pin sits at VDD / 2, reads random bits and warns after 1 ms (`W_MCU_PIN`) | `pin BTN in`, `in pullup`, `in pulldown`; read `BTN`, `BTN is low` |
| Edge interrupt | EXTI rising / falling / both | event-located threshold crossing runs the block at the exact instant | `when BTN falls` … `end` (`rises`, `changes`) |
| ADC | 10-12 bit SAR, Vref = VDDA | quantizes the pin voltage against the actual VDD at the instant it is read | `pin POT analog` (`bits 10`); `POT` = volts, `POT.counts` = code |
| DAC | 8-12 bit, buffered | code = round(v / `vdd` · (2^bits − 1)), drives code / (2^bits − 1) of the actual VDD behind `rdac` (100 Ω; full scale reaches VDD) | `pin OUT dac`; `OUT = 1.2V` |
| PWM (timer output) | edge-aligned, preload register | exact edges on breakpoints; a new duty takes effect at the next period, as with a preload; a complementary pin (timer CHxN with dead-time insertion) is high while the pwm pin is low, both turn-on edges delayed by the dead time, so the two are never high together; duty 0 / 1 hold steady levels with no dead-time notches | `pin FAN pwm 25kHz`; `FAN = 0.5` or `50%`; readout `FAN_duty`; `pin LO complement HI dead 200ns` |
| Timers, periodic interrupt | SysTick, timer update | drift-free periodic block | `every 1ms` … `end` |
| Delay | busy wait / sleep | the block parks until the breakpoint; others keep running | `wait 10ms` |
| UART | 8N1, idle high | TX bit by bit at the baud rate; RX samples mid-bit from the start edge; a low stop bit is a framing error (`W_MCU_BUS`, wrong baud); a floating RX warns | `bus U uart TX RX 115200`; `send U "hi" 10`; `when U gets` … `U.byte`; `read U into x` (waits); to talk to the PC, wire TX / RX crossed to a `chip:usb_uart` bridge (CH340C): what the MCU sends shows in the Console, text typed in the Console input reaches RX |
| I2C master | open-drain SDA / SCL, 100 / 400 kHz, ACK / NACK | quarter-bit timing; lines must rise when released (checked at START and at every SCL high): no pull-up = the transfer fails and `W_MCU_BUS` says to add 2.2-10 kΩ; targets ACK by pulling SDA (SSD1306, digipot `i2c`); NACK sets `.ack = 0` and warns | `bus I i2c SDA SCL 400kHz`; `send I 0x3C 0x00 0xAF`; `read I 0x48 2 into x`; `I.ack` |
| SPI master | mode 0, CS active low | CS low, MOSI set while SCK low, MISO sampled on the rising edge, CS high after the last byte; during reset (DC point) a CS without pull-up floats and warns | `bus S spi SCK MOSI MISO CS 1MHz`; `send S 0x12 0x34 into r`; `read S 2 into r` |
| CAN | bxCAN / FDCAN, 11-bit ids, stuffing, CRC-15, ACK slot | standard data frames bit by bit with stuffing and CRC; receivers destuff, check the CRC and drive the ACK slot; a node waits for 11 recessive bits before sending; works through `can` transceivers (CANH / CANL, 120 Ω terminations) or cross-wired at logic level | `bus C can TX RX 500k`; `send C 0x123 1 2 3`; `when C gets` … `C.id`, `C.len`, `C.byte(k)`; `C.ack` |
| Brown-out / reset | BOR, POR | pins released and the program stopped below `vbor` (1.8 V) and during the DC operating point; it starts again from the top when VDD returns | — |
| Supply current | mA | `idd` (10 mA) from VDD to GND plus every pin's drive current | readouts `idd`, `vdd`, `run` |

Not emulated (listed so nobody looks for them): watchdog, RTC calendar, DMA, input capture, quadrature encoder mode,
sleep modes, USB, Ethernet, I2C / SPI target (slave) mode, CAN arbitration between two senders that start in the
same bit, CAN remote / extended frames, UART parity / 2 stop bits, SPI modes 1-3, I2C clock stretching. ADC triggers
from PWM exist on the Rhai `ctrl` block (DEVICES.md "ctrl peripherals").

## The language

One statement per line; blocks end with `end`; `#` or `//` starts a comment. Names are case-sensitive, keywords are
lower case. Numbers take units: `10ms`, `100us`, `2s`, `25kHz`, `1MHz`, `3.3V`, `4k7`, `50%`, `0x3C`, `0b1010`.
Variables are global, start at 0 and need a value assigned somewhere before they are read.

| Statement | Meaning | Example |
|---|---|---|
| `pin NAME out [opendrain] [high]` | digital output, adds pin NAME to the chip | `pin LED out` |
| `pin NAME in [pullup\|pulldown]` | digital input | `pin BTN in pullup` |
| `pin NAME analog [bits N]` | ADC input (volts) | `pin POT analog bits 10` |
| `pin NAME dac [bits N]` | analog output (volts) | `pin OUT dac` |
| `pin NAME pwm FREQ` | PWM output (duty 0..1) | `pin FAN pwm 25kHz` |
| `pin NAME complement PWMPIN [dead TIME]` | complementary output of a pwm pin declared above it (one per pwm pin): high while PWMPIN is low, with TIME of dead time before each output turns on; it follows PWMPIN's period and duty and cannot be set itself | `pin HI pwm 20kHz` / `pin LO complement HI dead 200ns` |
| `bus NAME uart TX RX [baud]` | UART, pins TX and RX (named as written) | `bus U uart TX RX 9600` |
| `bus NAME i2c SDA SCL [rate]` | I2C master | `bus OLED i2c SDA SCL 400kHz` |
| `bus NAME spi SCK MOSI MISO CS [rate]` | SPI master | `bus D spi SCK MOSI MISO CS 1MHz` |
| `bus NAME can TX RX [rate]` | CAN controller | `bus CAN can TX RX 500k` |
| top-level statements | run once at start, before `loop` | `n = 0` |
| `loop` … `end` | repeats forever; a pass that lets no time go by lasts `tick` (1 ms) | `loop` / `LED toggle` / `wait 1s` / `end` |
| `every TIME` … `end` | periodic block (also `every 1kHz`) | `every 100ms` |
| `when PIN rises\|falls\|changes` … `end` | edge block | `when BTN falls` |
| `when BUS gets` … `end` | received UART byte / CAN frame | `when U gets` |
| `wait TIME` | pause this block (a unit is required) | `wait 10ms` |
| `if C` … `else if C` … `else` … `end` | condition | `if BTN is low` |
| `while C` … `end` | loop while true | `while BTN is high` |
| `repeat N` … `end` | loop N times | `repeat 8` |
| `NAME on\|off\|toggle` | set an output (`high` / `low` too) | `LED on` |
| `NAME = EXPR` | write a pin (level, duty, volts) or set a variable | `FAN = POT / 3.3V` |
| `print ITEMS` | Console line: texts and values | `print "v =" POT` |
| `send BUS ITEMS [into VAR]` | uart: text and bytes; i2c: address then bytes; spi: bytes (into = bytes read); can: id then up to 8 bytes | `send OLED 0x3C 0x40 font "HI"` |
| `read BUS ... into VAR` | uart: next byte (waits); i2c: `ADDR COUNT`; spi: `COUNT` | `read T 0x48 2 into raw` |
| `font "TEXT"` | in a send: 5×7 font column bytes (one blank column per character) | `send OLED 0x3C 0x40 font "OK"` |

Expressions: `+ - * / %`, `& | << >>` (integers), `< > <= >= == !=`, `and or not`, `X is high` / `X is low`,
`( )`, `time` (seconds since start), `true` / `false` / `high` / `low`, functions `min(a, b)` `max(a, b)` `abs(x)`
`clamp(x, lo, hi)` `round(x)` `floor(x)` `map(x, a, b, c, d)`. Reading a pin: digital input 0 / 1, analog input volts,
output its level, pwm its duty, dac its volts. Bus fields: `.byte`, `.byte(k)`, `.len`, `.id`, `.ack`; analog pins
`.counts`. Items in `print` / `send` are separated by spaces; write negative numbers in brackets there: `(-1)`.

Decisions (simplest option): a `send` / `read` blocks its own block until the transfer is done (like a blocking HAL
call); while one block uses a bus, another block's transfer queues; an `every` or `when` block that is still running
when it is due again is skipped; `every` / `when` blocks run before `loop` at the same instant (interrupts first);
bytes are `round(value) & 0xFF`; reading a variable that is never assigned is a compile error.

Errors name the line and say what to write, e.g. `U1 line 3 col 3: FAN is a pwm pin. Write FAN = 0.5 for 50 % duty`,
`line 4: wait 10 needs a unit: write wait 10ms or wait 10s`. Circuit mistakes are warnings with the fix:
`W_MCU_PIN` (floating input, over-current, shorted output), `W_MCU_BUS` (missing I2C pull-up, NACK, framing error,
floating SPI CS, unacknowledged CAN frame).

## Arduino style

The same language also reads like the code you would flash. Both styles run on one engine and can be mixed in one
program. A program counts as Arduino style when it uses braces, semicolons, `let` / `const` / `fn`, `setup`, or a call such
as `digitalWrite(LED, HIGH)`. Everything is turned into the line statements above before it runs, so the timing and
the electrical behaviour are the same, and an error still names the line and column you wrote.

```
const DIVIDER = 4.0                      // the divider ratio, so the loop works in output volts
pin VOUT_SENSE = PA0 analog 12bit        // the name in the code, the chip pin it is wired to
pin GATE       = PA8 pwm 100kHz
let target = 5.0, kp = 0.005, ki = 150, integ = 0.35

every(50us) {                            // dt is this period in seconds
  let vout = volts(VOUT_SENSE) * DIVIDER
  let err = target - vout
  integ = constrain(integ + ki * err * dt, 0, 0.9)
  duty(GATE, constrain(integ + kp * err, 0, 0.9))
}
every(1ms) { Serial.println("Vout", vout, "duty", duty(GATE)) }
```

| Write | Meaning |
|---|---|
| `setup { ... }`, `loop { ... }` | `setup` runs once, `loop` repeats (a pass that lets no time go by lasts `tick`, 1 ms). `void setup() { ... }` and `void loop() { ... }` work too, and `setup` may come after `loop` in the file |
| `every(50us) { ... }`, `every(20kHz) { ... }` | periodic block. Inside it `dt` is the period in seconds |
| `on(BTN, FALLING) { ... }`, `on(BTN, FALLING, debounce: 20ms) { ... }` | edge block (`RISING`, `FALLING`, `CHANGE`). `debounce:` ignores a later edge that comes within that time of the last one that counted |
| `attachInterrupt(BTN, handler, FALLING)` | calls `fn handler()` at each edge, with an optional fourth value for the debounce time |
| `pinMode(PIN, OUTPUT)` | `OUTPUT`, `INPUT`, `INPUT_PULLUP`, `INPUT_PULLDOWN`. Sets the role of a pin |
| `digitalWrite(PIN, HIGH)`, `toggle(PIN)` | set or flip an output. `digitalWrite(PIN, expr)` writes true or false |
| `digitalRead(PIN)` | 0 or 1 |
| `analogRead(PIN)` | ADC counts (the pin's `bits`, 12 by default). `volts(PIN)` is the same reading in volts. `analogReadResolution(10)` sets the bits of the pins that do not say |
| `analogWrite(PIN, 0..255)` | PWM duty as Arduino counts it. `duty(PIN, 0..1)` sets the duty, `duty(PIN)` reads it |
| `pwm(PIN, 25kHz, 0.4)` | frequency and duty. The frequency must be a number and is fixed where the pin is first declared or used. A pin with no frequency runs at 490 Hz |
| `dac(PIN, 1.2V)` | DAC output |
| `delay(500)`, `delay(5ms)`, `delayMicroseconds(50)` | a bare number in `delay` is milliseconds, as in Arduino. A value with a unit keeps it. A variable in `delay` is milliseconds |
| `millis()`, `micros()` | whole milliseconds or microseconds since start. `time` is still seconds |
| `Serial.println("v", x)`, `Serial.print(...)`, `print(...)` | a line in the Console. `Serial.begin(9600)` is accepted and does nothing |
| `let x = 0`, `int n = 3`, `float k = 1.5`, `const LIMIT = 30` | variables are global numbers. Inside a `fn` they are local to that call |
| `x++`, `x--`, `x += 2`, `x -= 2`, `x *= 2`, `x /= 2` | one statement on its own line |
| `if (c) { ... } else if (c) { ... } else { ... }`, `if (c) stmt` | conditions use `&&`, `\|\|`, `!`, `==`, `!=` or the words `and`, `or`, `not` |
| `while (c) { ... }`, `repeat (8) { ... }` | loops. There is no `for`, use `repeat` or `while` |
| `fn name(a, b) { ... return a + b }` | a helper. `return` must be the last statement of its branch, a function cannot call itself, and the call is copied in place, so each call has its own variables. Calls are not allowed in `while` or `else if` conditions |
| `constrain(x, lo, hi)`, `clamp`, `map`, `min`, `max`, `abs`, `round`, `floor` | maths |

**Pins by name.** A name becomes a pin of the chip the moment the code uses it. `pin NAME kind` and `pinMode` say what it is.
Otherwise the way it is used decides: `analogRead(P)` makes P an analog input, `digitalWrite(P, ...)` an output,
`digitalRead(P)` or `on(P, ...)` an input, `pwm(P, ...)` or `analogWrite(P, ...)` a PWM output. Using one pin in
two ways is an error that names both lines. `const LED = PA5` and `pin LED = PA5 out` name the chip pin PA5 as LED in
the code. A typing mistake in a name makes a new pin on the generic chip, which shows on the symbol, and an error on a
preset, with a "did you mean".

**Pin kinds** accept `12bit` as well as `bits 12`: `pin POT analog 12bit`.

**Language tag.** The Code tab has a Language box: Auto, MCU language or Rhai. Auto reads the code with comments and
strings left out: a program that defines `fn init(` or `fn step(`, or any `fn name(` with nothing of the MCU language
in it, is Rhai. Anything else is the MCU language, so `fn` can be used for helpers. The choice is stored in the part
parameter `lang` (`mcu`, `rhai` or `auto`).

**Numbers as C reads them.** `%` keeps the sign of the left value (`-7 % 3` is -1, `5.5 % 2` is 1.5). Bit operators bind looser
than comparisons as in C, so `a & 1 == 1` is `a & (1 == 1)`: write `(a & 1) == 1`. A variable declared with `int`, `long`,
`byte`, `unsigned` and the like keeps whole numbers (`int h = 7 / 2` is 3, and so is every later value stored in it), while
`let` and `float` keep fractions. Inside one expression, `7 / 2` is still 3.5. `'A'` is 65, `micros()` and `millis()` are
whole numbers of the elapsed time. `Serial.print` leaves the Console line open and the next `Serial.print` or `Serial.println` of the same instant goes on it (a line left open over a delay is closed by the next print). A pin cannot be called `HIGH`, `LOW`, `INPUT`, `OUTPUT`, `RISING`, `FALLING` or `CHANGE`.

**Not in Arduino style yet:** arrays, strings as values, `for`, `switch`, recursion, changing a PWM frequency while
the program runs, ADC triggered by the PWM counter and comparators (those stay on the Rhai `ctrl` block).

## Pins on the schematic

The generic `mcu` symbol shows VDD (top), GND (bottom) and the declared pins in declaration order: inputs (`in`,
`analog`, UART RX, SPI MISO, CAN RX) on the left, the rest on the right. Editing the code re-draws the chip; wires
stay on the pins that keep their name. On a preset (ATmega328P, ATtiny85, STM32F103) a declared name is a pin of the
chip (`pin PB5 out`), a board name (`pin LED = D13 out`, `A0`, `LED_BUILTIN`) or a name of your own for a chip pin
(`pin VOUT_SENSE = PA0 analog`). Board names: Arduino Uno numbering on the ATmega328P (D0 to D13, A0 to A7), the
ATtiny core numbering on the ATtiny85 (D0 to D5, A0 to A3) and A0 to A9 plus LED_BUILTIN (PC13) on the Blue Pill.
The symbol keeps the chip's own pin name and draws the name from your code next to the lead, in small type. On the generic chip the
declared name is the pin and the label after `=` is drawn next to it.

While the simulation runs, each pin the code uses gets a dot where its lead meets the box: red for high, blue for low,
grey for floating, orange for PWM (with its duty in percent next to it) and green for an analog pin (with its volts).
The Code tab lists the same pins in a **Pin map** table with their role, their value now and two buttons,
**Scope** (adds the pin voltage to the scope) and **Logic** (adds it to the logic analyzer).

A program that defines `fn init(` or `fn step(` is the old Rhai ctrl API (`pinmap` maps its channels), so old circuits
keep working. A comment or a text that only mentions `fn name(` no longer changes the language.

## The Code tab

Typing offers completions from the pins of the part and the words of the language (Ctrl+Space asks for them, Tab or
Enter takes one, Esc closes the list). After `analogRead(` only analog pins are offered, after `on(PIN, ` the edges,
and so on. Pointing at a pin name shows what it is and its value now ("VOUT_SENSE (PA0): analog input. 2.31 V, 2865
counts"), and pointing at a word of the language shows its form. A mistake is underlined at its column and carries a
plain sentence, with "Did you mean" where a near name exists. A click on the sentence below the editor jumps to the line.
When a program does not compile it does not start at all, and the sentence gives the reason. The built-in reference card has the
Arduino, MicroPython and BetterSPICE forms side by side.

**Export.** The Export box in the Code tab turns a program in the Arduino style into `sketch.ino` or an STM32 HAL
`main_app.c` (`app_init()` and `app_loop()` to call from `main`). Pin names stay, `every` becomes a `micros()` timer
test, `on(...)` becomes an interrupt handler with the debounce, `volts(P)` becomes the ADC reading scaled to VDD, and
`%` on numbers becomes `fmodf`. The program is not compiled for you: pin numbers that the chip does not give, the
PWM frequency and the ADC and timer set-up are marked TODO. A program in the line style is refused.

When the WASM engine could not load and the JS live engine is used, a program in the MCU language runs there too: the JS engine has its own copy of the compiler, the Arduino lowering and the interpreter (ui/src/engine/js/j2), with the same pins, timing, buses and messages, checked against the WASM engine by ui/tests/js-fallback-j2.test.mjs. The JS engine also has the program debugger (breakpoints, pause, step, the variables and pins of the Code tab), the logic-analyzer channels, an mcu without a program in the MCU language (the gpio modes, a Rhai program on a pinmap) and every display variant (hd44780, oled_i2c, oled_spi, tft_spi, epaper), checked against the WASM engine by ui/tests/js-fallback-j3.test.mjs. A Rhai program runs on the JS engine's own Rhai subset, with Rhai's integer (i64) and float (f64) types and their rules for arithmetic, overflow, comparison, conversion and printing, checked against the WASM engine by ui/tests/js-fallback-j5.test.mjs. Strings (backtick strings with `${...}`, escapes, raw strings), the check for undefined variables and assignments to a constant when the code loads, and the `;` rule between statements follow Rhai, checked by ui/tests/js-fallback-hm2.test.mjs. Left: sin, exp, ln and `**` on floats use the browser's math, which can differ from the WASM engine in the last digit, and the subset has no switch, do, closures, function pointers, characters, the `in`, `??` and `?.` operators, the for loop's counter (`for (x, i) in ...`), most string and array methods (such as to_upper, sub_string, sort and map) or type_of, does not apply the engine's limits (32 call levels, strings of 4096 characters, maps of 4096 items, expression depth), and words some syntax errors differently. A program that uses one of these loads with an error in the JS engine, or runs on where the WASM engine stops at a limit.

## Parameters

`vdd` (3.3 V: DAC full scale), `rout` (25 Ω), `tr` (10 ns), `r_pull` (40 kΩ), `rdac` (100 Ω), `imax` (25 mA),
`tick` (1 ms), `vbor` (1.8 V), `idd` (10 mA).

## Examples

`examples/digital-control/`: `mcu-blink`, `mcu-button-led`, `mcu-pot-pwm-fan`, `mcu-uart-two-mcus`, `mcu-i2c-oled`,
`mcu-can-two-nodes`, `mcu-i2c-rtc-clock` (sources: `examples/_src/46-mcu.mjs`), and `mcu-dac-sine` (timer interrupt
and DAC, a 500 Hz sine with its spectrum), `mcu-servo-pot` (1 to 2 ms servo pulses at 50 Hz from a pot),
`mcu-stepper-driver` (full steps through a dual H-bridge), `mcu-ntc-thermostat` (NTC table, hysteresis, relay and fan),
`mcu-button-short-long` (debounce, short and long press), `mcu-spi-595-seven-segment` (SPI into a 74HC595 and a
7-segment digit, with the SPI decoder), `mcu-uart-command-pwm` (a text command parser that sets a PWM, with the UART
decoder) and `mcu-touch-rc-timing` (a touch pad timed by its RC charge) (sources: `examples/_src/66-mcu-more.mjs`). The `chip` variants `eeprom` (24C02), `spi_flash` (W25Q) and `rtc` (DS1307) answer the I2C / SPI masters, and so do the configurable register-map targets `i2c_dev` (address `addr`, write the register pointer then read or write) and `spi_dev` (command byte: bit 7 = read, bits 6..0 the register) (DEVICES_EXT.md `chip`).
