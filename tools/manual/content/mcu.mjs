// Chapter: Programming the MCU. The MCU language (engine: mcu_lang.rs, mcu_run.rs), its peripherals, the templates and examples.
// Source of truth: docs/MCU_PERIPHERALS.md, ui/src/panels/inspector/mculang.ts.
import { fig, tbl, k, m, act, note, tip, caution, steps, bullets, see, ifsee, example, ref, code, params, recover } from '../lib.mjs';

const P = 'Default, Code tab, part file';

export const mcuCh = () => `
<p class="lead">The microcontroller part runs a short program that you write on its <b>Code</b> tab, in a small language made for pins. Name a pin in the code and it appears on the chip. The pins behave like real ones: an input can float, an output has a drive limit, and I²C needs pull-up resistors.</p>
${fig('mcu-symbol', 'An MCU whose code declares <code>bus OLED i2c SDA SCL 400kHz</code>: the chip has VDD, GND, SDA and SCL, and nothing else. R1 is one of the two pull-ups.', 'narrow', { crop: false, width: 110 })}
<h3>What the MCU part is</h3>
<p>The part is <code>mcu</code> (designator U), placed from the library: type <b>microcontroller</b> in the search box and pick the tile <b>MCU · Generic</b> (family <i>"Microcontrollers and processors"</i>). It has VDD at the top and GND at the bottom. Every pin you declare in the code is added in the order you wrote it: inputs on the left, everything else on the right.</p>
${tbl(['You want', 'Do this'], [
  ['Your own pins and a program', 'Use the <b>Generic</b> variant (the default). Write the program on the Code tab. Pins come from the code.'],
  ['A real package, such as ATmega328P, ATtiny85 or STM32F103C8', 'Pick that variant. The pins are the package pins, and the names you declare must be pin names of the chip, for example <code>pin PB5 out</code>.'],
  ['The old script API (<code>fn step()</code>, <code>pinmap</code>)', 'A program that contains <code>fn name(</code> still runs as before, as for the control block (' + ref('ctrl') + '). Everything below is the new language.'],
])}
<p>The program runs in the live simulation and in Simulate, on the same pins, in simulated time. Several MCUs in one circuit each run their own program. It runs from the top when the supply comes up, and stops when VDD falls below the brown-out level.</p>
<h3>Your first program: Blink</h3>
<p>This program blinks an LED once a second and takes about five minutes to build. The LED pin of the chip toggles every 500 ms, and the LED lights in step.</p>
${steps([
  'Press ' + k('Ctrl+N') + ' for a new circuit. Press ' + k('V') + ', click once, then press ' + k('G') + ' and click under it. Set the source to <code>3.3</code> V and wire its two pins.' + see('A 3.3 V source with a ground. This is the supply.'),
  'Click the library search box, type <code>microcontroller</code>, and click the tile <b>MCU · Generic</b>. Click the sheet to place it, then press ' + k('Esc') + '.' + see('A box named U1 with only <b>VDD</b> and <b>GND</b>. Wire VDD to the + of the source and GND to ground.'),
  'Select U1. In the inspector click the <b>Code</b> tab. Open the <b>Template…</b> list and pick <b>Blink</b>.' + see('The code box holds <code>pin LED out</code> and a <code>loop</code>. The chip now has a third pin, <b>LED</b>, on its right side.'),
  'Place a resistor (' + k('R') + ', <code>330</code> Ω) and an LED (type <code>LED</code> in the library search and click the red LED), and wire the LED pin to R1, R1 to the LED anode, and the LED cathode to ground. Press ' + k('P') + ' and click the wire at the LED pin.' + see('A probe tag <b>V LED pin</b> on the wire.'),
  'Press ' + k('Ctrl+R') + ' if the simulation is paused.' + see('The pin goes between 0 V and 3.3 V every 500 ms on the scope, the LED lights and goes dark, and the current through it is about 4 mA.'),
])}
${fig('mcu-blink-run', 'The finished Blink circuit running: the LED pin on the scope, and the current through the LED below it. The example <b>MCU blink</b> in Digital control is the same circuit.')}
${ifsee('no LED pin on the chip,', 'the code does not declare one. Check that the first line is <code>pin LED out</code> and that the Code tab shows <i>No script errors</i>.')}
${ifsee('the pin toggles but the LED stays dark,', 'the LED is wired the wrong way round, or its current path is open. Probe the wire between R1 and the LED.')}
<p>The Code tab is the whole editor:</p>
${fig('mcu-code', 'The Code tab of an MCU: quick fields, the Template list, the program with colours and line numbers. The chip has the pins POT and FAN because the code declares them.', 'narrow', { crop: false, width: 80 })}
${tbl(['Part of the tab', 'What it does'], [
  ['<b>DAC full scale</b>, <b>Loop tick</b>, <b>Pin resistance</b>', 'Quick fields for <code>vdd</code>, <code>tick</code> and <code>rout</code> (' + ref('mcu#Parameters') + ').'],
  ['<b>Template…</b>', 'Replaces the code with a ready program (' + ref('mcu#Templates and examples') + '). One undo step.'],
  ['The code box', 'Colours for keywords, pin kinds and numbers. Tab inserts two spaces. A line with an error is marked red in the gutter.'],
  ['The status line', '<b>No script errors</b>, or <b>Line N:</b> and what to write instead. Circuit warnings (<code>W_MCU_PIN</code>, <code>W_MCU_BUS</code>) show here with their fix too.'],
  ['<b>Syntax</b>', 'A fold-out list of every statement with a one-line meaning.'],
])}
<p>The code applies when you leave the editor or press ${k('Ctrl+S')} in it. Editing the code redraws the chip. Wires stay on every pin that keeps its name.</p>
${fig('mcu-code-syntax', 'The Syntax list under the code.', 'narrow', { crop: false, width: 80 })}
<h3>Declarations: pin and bus</h3>
<p>Declarations come first. Each adds pins to the chip, named as you write them. Names are case-sensitive, and a name can be used once.</p>
${tbl(['Line', 'Adds', 'Options'], [
  ['<code>pin NAME out</code>', 'Digital output', '<code>opendrain</code>: pulls low only. <code>high</code>: starts high.'],
  ['<code>pin NAME in</code>', 'Digital input', '<code>pullup</code> or <code>pulldown</code>: an internal 40 kΩ.'],
  ['<code>pin NAME analog</code>', 'ADC input, reads volts', '<code>bits N</code> (default 12).'],
  ['<code>pin NAME dac</code>', 'Analog output, volts', '<code>bits N</code>.'],
  ['<code>pin NAME pwm FREQ</code>', 'PWM output, value is the duty 0 to 1', 'FREQ such as <code>25kHz</code>.'],
  ['<code>pin NAME complement PWMPIN [dead TIME]</code>', 'Complementary PWM output of a pwm pin declared above it', '<code>dead 200ns</code>: dead time before each output turns on. Set the duty on PWMPIN, not on NAME.'],
  ['<code>bus NAME uart TX RX [baud]</code>', 'Two pins, TX and RX', 'Baud, default 9600.'],
  ['<code>bus NAME i2c SDA SCL [rate]</code>', 'Two open-drain pins, master', 'Rate such as <code>400kHz</code> (default 100 kHz).'],
  ['<code>bus NAME spi SCK MOSI MISO CS [rate]</code>', 'Four pins, master, mode 0', 'Rate such as <code>1MHz</code> (default 1 MHz).'],
  ['<code>bus NAME can TX RX [rate]</code>', 'Two pins, standard frames', 'Rate such as <code>500k</code> (default 500 kbit/s).'],
])}
<p>Pins on the left of the chip are the inputs (<code>in</code>, <code>analog</code>, UART RX, SPI MISO, CAN RX). The names after a bus (<code>TX</code>, <code>SDA</code>) are the pin names. The first word (<code>U</code>, <code>OLED</code>) names the bus in the program: <code>send OLED …</code>. A pin cannot also be a supply pin: <code>VDD</code> and <code>GND</code> are reserved.</p>
<h3>Blocks: loop, every and when</h3>
<p>Lines outside a block run once at the start, in order. A block is closed with <code>end</code>. Several blocks run side by side, each with its own place in its code, so a <code>wait</code> in one never stops another.</p>
${tbl(['Block', 'Runs', 'Example'], [
  ['<code>loop</code> … <code>end</code>', 'Over and over. A pass that waits for no time lasts one <b>tick</b> (1 ms), so a loop without <code>wait</code> never hangs the simulation.', '<code>loop</code> / <code>LED toggle</code> / <code>wait 1s</code> / <code>end</code>'],
  ['<code>every TIME</code> … <code>end</code>', 'Periodically, from the start, with no drift. <code>every 1kHz</code> works too.', '<code>every 100ms</code>'],
  ['<code>when PIN rises</code> … <code>end</code>', 'When the pin goes high (<code>falls</code>: low, <code>changes</code>: either). The edge is found at its exact instant.', '<code>when BTN falls</code>'],
  ['<code>when BUS gets</code> … <code>end</code>', 'When a UART byte or a CAN frame arrives. Read it with <code>BUS.byte</code>, <code>BUS.id</code>.', '<code>when U gets</code>'],
])}
${bullets([
  '<code>every</code> and <code>when</code> blocks run before <code>loop</code> at the same instant, like interrupts.',
  'An <code>every</code> or <code>when</code> block that is still running when it’s due again is skipped.',
  '<code>wait TIME</code> pauses only its own block. The time counts from when the block woke up, so a loop of <code>wait 10ms</code> doesn’t drift.',
  'A <code>send</code> or <code>read</code> holds its own block until the transfer is done. While one block uses a bus, another block\’s transfer on that bus queues.',
])}
<h3>Statements</h3>
${tbl(['Statement', 'What it does', 'Example'], [
  ['<code>NAME on</code> / <code>off</code> / <code>toggle</code>', 'Set a digital output (<code>high</code> and <code>low</code> work too).', '<code>LED toggle</code>'],
  ['<code>NAME = EXPR</code>', 'Write a pin (a level, a PWM duty 0 to 1, or volts on a DAC), or set a variable.', '<code>FAN = POT / 3.3V</code>'],
  ['<code>wait TIME</code>', 'Pause this block. The unit is required.', '<code>wait 10ms</code>'],
  ['<code>if C</code> / <code>else if C</code> / <code>else</code> / <code>end</code>', 'Condition.', '<code>if BTN is low</code>'],
  ['<code>while C</code> … <code>end</code>', 'Repeat while the condition holds.', '<code>while BTN is high</code>'],
  ['<code>repeat N</code> … <code>end</code>', 'Repeat N times.', '<code>repeat 8</code>'],
  ['<code>print ITEMS</code>', 'One line in the Console: texts and values, separated by spaces.', '<code>print "v =" POT</code>'],
  ['<code>send BUS ITEMS [into VAR]</code>', 'UART: text and bytes. I²C: the 7-bit address, then bytes. SPI: bytes (<code>into</code> receives the bytes read). CAN: an id, then up to 8 bytes.', '<code>send OLED 0x3C 0x00 0xAF</code>'],
  ['<code>read BUS … into VAR</code>', 'UART: the next byte (waits for it). I²C: <code>ADDR COUNT</code>. SPI: <code>COUNT</code>.', '<code>read T 0x48 2 into raw</code>'],
  ['<code>font "TEXT"</code>', 'Inside a <code>send</code>: the 5 × 7 font column bytes of the text, for a display.', '<code>send OLED 0x3C 0x40 font "HI"</code>'],
])}
<p>Variables are global. Each one must be set somewhere in the program, or the code is refused with <i>y has no value: set it first</i>. Until that line runs, the variable reads 0. Write a negative number in brackets inside <code>print</code> and <code>send</code>: <code>(-1)</code>.</p>
<h3>Expressions, units and functions</h3>
${tbl(['Item', 'Forms', 'Notes'], [
  ['Numbers with units', '<code>10ms</code> <code>100us</code> <code>2s</code> <code>25kHz</code> <code>1MHz</code> <code>3.3V</code> <code>4k7</code> <code>50%</code>', 'A time needs its unit: <code>wait 10</code> is an error. <code>50%</code> is 0.5.'],
  ['Hex and binary', '<code>0x3C</code> <code>0b1010</code>', 'Bytes sent are <code>round(value) &amp; 0xFF</code>.'],
  ['Arithmetic', '<code>+ - * / %</code>', ''],
  ['Bits (whole numbers)', '<code>&amp; | &lt;&lt; &gt;&gt;</code>', ''],
  ['Comparison', '<code>&lt; &gt; &lt;= &gt;= == !=</code>', 'True is 1, false is 0.'],
  ['Logic', '<code>and or not</code>, <code>X is high</code>, <code>X is low</code>', '<code>true</code>, <code>false</code>, <code>high</code> and <code>low</code> are 1 or 0.'],
  ['Time', '<code>time</code>', 'Seconds since the start.'],
  ['Functions', '<code>min(a, b)</code> <code>max(a, b)</code> <code>abs(x)</code> <code>clamp(x, lo, hi)</code> <code>round(x)</code> <code>floor(x)</code> <code>map(x, a, b, c, d)</code>', '<code>map(POT, 0, 3.3, 0, 255)</code> turns volts into a byte.'],
  ['Reading a pin', 'the pin\’s name', 'A digital input reads 0 or 1, an analog input volts, an output its level, a PWM pin its duty, a DAC pin its volts.'],
  ['Fields', '<code>.counts</code> <code>.byte</code> <code>.byte(k)</code> <code>.len</code> <code>.id</code> <code>.ack</code>', '<code>POT.counts</code> is the raw ADC code. <code>OLED.ack</code> is 1 if the last I²C address was answered. <code>CAN.byte(0)</code> is the first data byte.'],
  ['Comments', '<code>#</code> or <code>//</code>', 'To the end of the line.'],
])}
<h3>Errors in the code</h3>
<p>A mistake in the program is an <code>E_SCRIPT</code> error. The message names the line and column and says what to write. It shows under the code and in the Diagnostics tab, and the line is marked red. The program doesn’t run until it’s fixed.</p>
${fig('mcu-code-error', '<code>wait 500</code> has no unit: line 6 is marked and the message says what to write.', 'narrow', { crop: false, width: 80 })}
${tbl(['Message', 'Fix'], [
  ['<i>"FAN is a pwm pin; write FAN = 0.5 for 50 % duty"</i>', 'Write a duty from 0 to 1 (or <code>50%</code>), not <code>on</code>.'],
  ['<i>"wait 10 needs a unit: write wait 10ms or wait 10s"</i>', 'Add the unit.'],
  ['<i>"y has no value: set it first (e.g. y = 0) or declare it as a pin"</i>', 'Assign the variable before the first line that reads it.'],
  ['<i>"this never runs: the loop on line 2 repeats forever …"</i>', 'Lines after a <code>loop</code> in the same block can never run. Put them above it, or in an <code>every</code> or <code>when</code> block.'],
  ['<i>… is a supply pin</i>', 'Do not declare VDD or GND. Use other names for I/O pins.'],
  ['<i>"… = 2 is above 1; a pwm duty goes from 0 to 1"</i> (a warning)', 'Scale the duty to 0 to 1.'],
])}
<h3>GPIO: outputs and inputs</h3>
${code(`pin LED out
pin BTN in pullup
pin SDA_X out opendrain
pin CS out high`)}
${tbl(['Part', 'What happens electrically'], [
  ['Output', 'Driven from the chip\’s own VDD and GND pins through <b>rout</b> (25 Ω), with 10 ns edges. An output isn’t a power source: with the supply unwired it cannot drive anything.'],
  ['Open-drain output', 'Pulls low only. It needs a pull-up to go high.'],
  ['Drive limit', 'More than <b>imax</b> (25 mA) for 10 µs warns <code>W_MCU_PIN</code>. If the pin sits at the opposite level the message says it’s shorted or fights another output.'],
  ['Input', 'Low below 0.3 VDD, high above 0.7 VDD, with hysteresis, measured against the actual supply.'],
  ['<code>pullup</code>, <code>pulldown</code>', 'An internal 40 kΩ resistor to VDD or GND. A push button to ground needs nothing else.'],
  ['A floating input', 'A pin with no pull and nothing connected rests at half the supply, reads random bits, and warns <code>W_MCU_PIN</code> after 1 ms.'],
  ['Edge events', '<code>when BTN falls</code> runs at the exact instant the input crosses its threshold, not on the next tick.'],
])}
${example('Press a button, light an LED', ['Open <b>Digital control</b> and the example <b>MCU button to LED with the internal pull-up</b>.', 'Click the switch SW1 while it runs.', 'Select U1, open the Code tab and delete the word <code>pullup</code>.'], 'The LED follows the switch within 10 ms. After you delete <code>pullup</code>, the pin BTN floats and the warning <code>W_MCU_PIN</code> appears in about a millisecond.')}
${fig('mcu-warn-float', 'Without <code>pullup</code> the input BTN floats. The warning names the pin, the level it sits at and the fix.')}
<h3>ADC and DAC</h3>
${code(`pin POT analog bits 10
pin OUT dac

every 100ms
  print "pot" POT "V," POT.counts "counts"
end

OUT = 1.2V`)}
${bullets([
  '<b>ADC:</b> the pin voltage is measured at the instant it’s read and quantised against the actual supply, with <code>bits</code> bits (default 12). <code>POT</code> reads volts, <code>POT.counts</code> the code. If VDD sags, the reading changes, as on a real chip.',
  '<b>DAC:</b> <code>OUT = 1.2V</code> sets the code <code>round(v / vdd · (2<sup>bits</sup> − 1))</code>. The pin drives that fraction of the actual supply through <b>rdac</b> (100 Ω). Set the full scale with <b>vdd</b> in the quick fields.',
])}
<h3>PWM</h3>
${code(`pin FAN pwm 25kHz

loop
  FAN = POT / 3.3V
  wait 5ms
end`)}
<p>The edges are exact, not sampled on a tick. A new duty takes effect at the next period, as with a timer preload register. The pin reads back its duty, and the live values show <code>FAN_duty</code>. A duty above 1 is clamped and warns.</p>
<h4>Complementary outputs with dead time</h4>
<p>A half bridge needs two outputs that are never on together. Declare the second pin as the <b>complement</b> of the first, with a dead time:</p>
${code(`pin HI pwm 20kHz
pin LO complement HI dead 200ns

HI = 0.3`)}
<p><code>LO</code> follows the period and the duty of <code>HI</code>, including the rule that a new duty starts at the next period. <code>HI</code> goes high one dead time after the period starts and low at duty · T. <code>LO</code> goes high one dead time after <code>HI</code> falls and low at the end of the period. They are never high together, and the edges are exact. At duty 0 and duty 1 the pins hold steady levels, with no dead-time notches, as a timer does at CCR = 0 and CCR = ARR. A pwm pin has at most one complement, and the complement is drawn on the right of the chip like any output.</p>
${bullets([
  'Write the duty on the main pin. <code>LO = 0.5</code> is an error: <i>"LO is a complementary pwm pin; it follows its pwm pin. Set the duty on that pin"</i>.',
  'The main pin must be a pwm pin declared above the complement, and <code>dead</code> needs a time (<code>dead 200ns</code>).',
])}
${example('A pot sets a fan speed', ['Open <b>Digital control</b> and <b>MCU pot to PWM fan speed</b>.', 'Click the potentiometer RV1 and change its wiper with the slider.'], 'The duty and the fan current follow the pot. M1 switches the 12 V fan, and D1 catches the motor current when M1 turns off.')}
<h3>UART</h3>
${code(`bus U uart TX RX 9600

loop
  send U "hi" 10
  wait 1s
end

when U gets
  print "got" U.byte
end`)}
${bullets([
  'Each byte is sent as 8N1, bit by bit at the baud rate. The TX line idles high.',
  'The receiver samples in the middle of each bit, from the start edge it finds. A low stop bit is a framing error: <code>W_MCU_BUS</code> says the baud rates probably differ.',
  'Wire TX of one chip to RX of the other. A floating RX warns, because an idle line must be high.',
  '<code>send U "text" 10 0x41</code> sends text and bytes. <code>read U into x</code> waits for the next byte.',
  'To talk to the PC, wire TX and RX crossed to a USB-UART bridge (<code>chip</code>, variant <code>usb_uart</code>) at the same baud rate. What the MCU sends shows in the Console as lines, and text typed in the Console input bar arrives in <code>when U gets</code> (' + ref('dev-iface#Chips and displays') + ').',
])}
${example('Send a pot reading to another MCU', ['Open <b>Digital control</b> and <b>Two MCUs over UART</b>.', 'Open the Console (' + k('Alt+5') + ') and turn the pot.'], 'U2 prints <i>got 127</i>, <i>got 140</i> and so on as the byte changes, and its LED brightness follows.')}
${fig('mcu-uart-run', 'Two MCUs over UART: the byte from U1 shows in the Console and sets the LED brightness of U2.')}
<h3>I²C</h3>
${code(`bus OLED i2c SDA SCL 400kHz

send OLED 0x3C 0x00 0xAF
if OLED.ack == 0
  print "no answer: check the address and the pull-ups"
end
read OLED 0x48 2 into t`)}
${tbl(['Part', 'What happens electrically'], [
  ['Lines', 'SDA and SCL are open-drain. They go high only through pull-up resistors, so the circuit needs <b>2.2 kΩ to 10 kΩ</b> from each to VDD.'],
  ['Timing', 'Quarter-bit steps at the chosen rate (100 kHz or 400 kHz). Both lines are checked to rise when released, at START and at every SCL high.'],
  ['No pull-up', 'The transfer fails, <code>OLED.ack</code> is 0, and <code>W_MCU_BUS</code> says <i>"add a pull-up resistor (2.2 kΩ to 10 kΩ)"</i>.'],
  ['A line held low', 'A target holding it, a short, or a pull-up far too weak for the bus. The warning says to use a stronger pull-up.'],
  ['Wrong address', 'No target answers (NACK). The transfer stops, <code>.ack</code> is 0, and <code>W_MCU_BUS</code> warns.'],
  ['Targets', 'The SSD1306 and the digital potentiometer (I²C) answer by pulling SDA low. So do the EEPROM and the RTC chips (' + ref('mcu#Memory, flash and RTC chips') + ').'],
])}
${fig('mcu-warn-i2c', 'The same OLED example with both pull-ups deleted: the transfer fails and the warning says what to add.')}
${example('Write to an OLED', ['Open <b>Digital control</b> and <b>MCU writes text to an I2C OLED</b>.', 'Select U2, the display, and look at its symbol.', 'Delete R1 and R2.'], 'The display shows HELLO. After the pull-ups go, the Console prints <i>no answer from the OLED</i> and Diagnostics shows <code>W_MCU_BUS</code>.')}
<h3>SPI</h3>
${code(`bus DAC spi SCK MOSI MISO CS 1MHz
code = 0

loop
  send DAC 0x00 code
  code = (code + 1) % 129
  wait 1ms
end`)}
${bullets([
  'Mode 0, chip select active low. CS goes low, MOSI changes while SCK is low, MISO is read on the rising edge, and CS goes high after the last byte.',
  '<code>send S 0x12 0x34 into r</code> transfers two bytes and puts what came back in <code>r</code>. <code>read S 2 into r</code> clocks out zeros and reads two.',
  'While the MCU is in reset, a CS with no pull-up floats, and a target could be selected at power-up. <code>W_MCU_BUS</code> says <i>"add a 10 kΩ pull-up from CS to VDD"</i>.',
  'Use <code>pin CS out high</code> instead of a bus CS when you need several targets on one clock.',
])}
<h3>CAN</h3>
${code(`bus CAN can TX RX 500k
pin BTN in pullup

loop
  send CAN 0x100 (BTN is low) * 255
  wait 10ms
end

when CAN gets
  if CAN.id == 0x100
    print "button" CAN.byte(0)
  end
end`)}
${bullets([
  'Standard 11-bit data frames, sent bit by bit with stuffing and a CRC. Receivers destuff, check the CRC and pull the ACK slot dominant.',
  'A node waits for 11 recessive bits before it sends or accepts a frame.',
  'Use a CAN transceiver (the <code>can</code> part: CANH, CANL) and a 120 Ω termination at each end of the bus. TX and RX can also be cross-wired directly for a logic-level bus.',
  'A frame nobody acknowledges sets <code>CAN.ack</code> to 0 and warns <code>W_MCU_BUS</code>: connect a second node with a <code>when CAN gets</code> block, at the same bit rate.',
])}
${example('Two nodes on a CAN bus', ['Open <b>Digital control</b> and <b>Two MCUs on a CAN bus</b>.', 'Click SW1 while it runs.'], 'U2 lights its LED while SW1 is pressed, and prints every 50th frame. RT1 and RT2 are the terminations.')}
<h3>Memory, flash and RTC chips</h3>
<p>Five variants of the <code>chip</code> part answer the I²C and SPI masters, so a program can read and write them (${ref('dev-iface#Chips and displays')}).</p>
${tbl(['Chip variant', 'Bus and address', 'What it does'], [
  ['<code>eeprom</code> (24C02)', 'I²C, <code>0x50</code> plus A2 A1 A0', '256 bytes, 8-byte page write, a 5 ms write cycle during which it doesn’t answer its address (poll with <code>.ack</code>), sequential read, WP high ignores writes.'],
  ['<code>spi_flash</code> (W25Q)', 'SPI mode 0, nCS', 'JEDEC id <code>0x9F</code> (EF 40 15), read <code>0x03</code>, write enable <code>0x06</code>, status <code>0x05</code>, page program <code>0x02</code> (only 1 to 0), sector erase <code>0x20</code> (45 ms).'],
  ['<code>rtc</code> (DS1307)', 'I²C, <code>0x68</code>', 'BCD seconds, minutes, hours, day, date, month and year registers that count simulated time. The clock starts when the seconds register is written.'],
  ['<code>i2c_dev</code> (any I²C sensor)', 'I²C, <b>addr</b> (0x48), +1 with ADDR high', 'Your register map (<b>regs</b>, <b>ro</b>) and a live reading you drag. <code>send D 0x48 REG BYTES</code> writes from REG. <code>send D 0x48 REG</code> then <code>read D 0x48 N into x</code> reads N registers from REG. Other addresses aren’t acknowledged.'],
  ['<code>spi_dev</code> (any SPI peripheral)', 'SPI mode 0 (cpol, cpha), CS', 'The same register map. <code>send D REG BYTES</code> writes from REG, and <code>send D 0x80+REG 0 0</code> reads, the data in <code>D.byte(1)</code> on.'],
])}
${code(`bus RTC i2c SDA SCL 100kHz
send RTC 0x68 0 0x00 0x30 0x12   # register 0, then 00 s, 30 min, 12 h
loop
  send RTC 0x68 0
  read RTC 0x68 3 into t
  s = (RTC.byte(0) >> 4) * 10 + (RTC.byte(0) & 15)
  print "seconds" s
  wait 1s
end`)}
<p>The fourth variant, <code>usb_uart</code>, is a USB-to-UART bridge whose USB side is the Console. It’s the way to talk to the PC from a program (${ref('dev-iface#Chips and displays')}).</p>
<h3>Reset, brown-out and supply current</h3>
${bullets([
  'While the circuit finds its DC operating point, and whenever VDD is below <b>vbor</b> (1.8 V), the pins are released and the program is stopped. It starts again from the top when the supply returns.',
  'The chip draws <b>idd</b> (10 mA) from VDD to GND, plus every pin\’s drive current. The live values show <code>idd</code>, <code>vdd</code> and whether the program is running.',
])}
<h3>Warnings you may see</h3>
<p>The language check finds mistakes in the program. These warnings find mistakes in the circuit around it. They appear in the Diagnostics tab (${k('Alt+6')}) and under the code.</p>
${tbl(['Code and message', 'Cause', 'Fix'], [
  ['<code>W_MCU_PIN</code> <i>"pin BTN floats: it sits at 1.1 V, between the logic levels … so it reads random values"</i>', 'An input or UART RX with nothing driving it, for 1 ms.', 'Write <code>pin BTN in pullup</code> (or <code>pulldown</code>), or add a 10 kΩ resistor to VDD or GND. For RX, wire it to the other side\’s TX.'],
  ['<code>W_MCU_PIN</code> <i>"pin LED sources 40 mA (an MCU pin is rated about 25 mA)"</i>', 'An output loaded more than <b>imax</b> for 10 µs.', 'Add a series resistor (about 330 Ω for an LED) or drive the load through a transistor.'],
  ['<code>W_MCU_PIN</code> <i>"pin X drives high but sits at 0.2 V … shorted to ground or fights another output"</i>', 'Two outputs tied together, or an output wired to a rail.', 'Never join two outputs. Use an open-drain output with a pull-up for a shared line.'],
  ['<code>W_MCU_BUS</code> <i>"SDA sits at 0.0 V when released … has no pull-up resistor"</i>', 'An I²C line with no pull-up.', 'Add 2.2 kΩ to 10 kΩ from SDA and SCL to VDD.'],
  ['<code>W_MCU_BUS</code> <i>"no target answered (NACK) on line 7"</i>', 'Wrong address, target not powered, or not wired.', 'Check the 7-bit address, the target\’s supply and the wiring.'],
  ['<code>W_MCU_BUS</code> <i>framing error</i>', 'The baud rates of the two UARTs differ.', 'Use the same rate in both <code>bus … uart</code> lines.'],
  ['<code>W_UART</code> <i>"framing error on RXD (the stop bit is low) …"</i>', 'A USB-UART bridge received a byte at another baud rate than its own.', 'Set the bridge\’s <b>baud</b> to the MCU\’s rate (' + ref('dev-iface#Chips and displays') + ').'],
  ['<code>W_MCU_BUS</code> <i>"chip select CS floats while the MCU is in reset"</i>', 'An SPI target could be selected at power-up.', 'Add a 10 kΩ pull-up from CS to VDD.'],
  ['<code>W_MCU_BUS</code> <i>"nobody acknowledged the CAN frame"</i>', 'No other node, or a different bit rate.', 'Add a second node with <code>when CAN gets</code> and 120 Ω terminations.'],
  ['<code>E_SCRIPT</code> <i>U1 line 3 col 3: …</i>', 'A mistake in the program.', 'Fix the line the message names.'],
])}
<h3>Arduino style, pin names and board names</h3>
<p>The code can look like Arduino code. Braces, <code>setup</code> and <code>loop</code>, <code>pinMode</code>, <code>digitalWrite(PIN, HIGH)</code>, <code>digitalRead</code>, <code>analogRead</code>, <code>analogWrite</code>, <code>delay</code>, <code>millis</code>, <code>Serial.println</code>, <code>fn</code> with <code>return</code>, <code>every(50us) { }</code> and <code>on(BTN, FALLING, debounce: 20ms) { }</code> all work. The older line statements (<code>LED on</code>, <code>wait 10ms</code>, <code>loop</code> ... <code>end</code>) still work in the same program, and old programs run exactly as before. The Arduino style is translated onto the same runtime, so a program in either style gives the same waveforms, and an error still names the line and column you wrote.</p>
${code(`pin BTN in pullup
pin FAN pwm 25kHz
let level = 0

on(BTN, FALLING, debounce: 20ms) {
  level = (level + 1) % 4
  duty(FAN, level / 3)
}`)}
<p>A name becomes a pin of the chip as soon as the code uses it, and its role is taken from its use or from <code>pinMode</code>. Two uses that disagree are an error that names both lines. You can also name a chip pin yourself: <code>pin VOUT = PA0 analog 12bit</code> makes the chip pin PA0 the pin VOUT in the code. The symbol keeps the chip\'s pin name and draws your name in small type beside the lead. On the ATmega328P, ATtiny85 and STM32F103 variants the board names also work, such as <code>D13</code>, <code>A0</code> and <code>LED_BUILTIN</code>. A name that is not a pin of the chip is an error with a <i>Did you mean</i>. The <b>Language</b> box on the Code tab (Auto, MCU language, Rhai) fixes the language when Auto guesses wrong. The MCU language runs on the WASM engine, which is the default, and from 0.8.0 on the JavaScript fallback too, with the same pins, timing, buses, messages, debugger and displays.</p>
<h3>Editor help</h3>
${bullets([
  '<b>Completion</b>: typing offers the pins of the part, the keywords and the Arduino names. It knows the context: <code>analogRead(</code> offers analog pins, <code>pinMode(P, </code> offers the modes, <code>on(P, </code> the edges. ' + k('Tab') + ' or ' + k('Enter') + ' takes one, ' + k('Esc') + ' closes the list and ' + k('Ctrl+Space') + ' opens it.',
  '<b>Hover</b>: pointing at a pin name shows its value now, for example <code>VOUT (PA0): analog input, 12bit. 1.20 V, 1495 counts</code>. Pointing at a word of the language shows its form. Pointing at an error shows its sentence.',
  '<b>Errors</b>: a wavy underline from the error column over the token, the plain sentence below it with a click to jump to the line, and <i>Did you mean</i> from a distance check over pins, variables, keywords and functions.',
  '<b>Reference card</b>: below the editor, a three-column cheat sheet (Arduino, MicroPython, BetterSPICE). The line style is folded below it.',
  ' ' + k('Enter') + ' keeps the indent and adds one after an opening brace.',
])}
<h3>Pin colours and the pin map</h3>
<p>While the simulation runs, a dot where each lead meets the symbol shows what the pin is doing.</p>
${tbl(['Colour', 'Meaning'], [
  ['Red', 'High.'],
  ['Blue', 'Low.'],
  ['Grey', 'Floating.'],
  ['Orange', 'PWM, with its duty in percent.'],
  ['Green', 'Analog, with its volts.'],
], 'fields')}
${fig('mcu-live', 'A running MCU: the pin dots on the symbol and the Pin map under the code.', '', { crop: false, width: 160 })}
<p>The <b>Pin map</b> under the editor lists each pin with its chip pin, its role and its value now. Its <b>Scope</b> button adds a probe on the pin and its <b>Logic</b> button adds a logic analyzer channel at half the supply. Clicking a pin name jumps to its line in the code.</p>
<h3>Debugging: breakpoints, Step and Variables</h3>
<p>Click a line number in the Code tab gutter to set a breakpoint, shown as an orange dot. A hollow dot marks a line that holds no statement, so it never stops there. Breakpoints belong to the part, move with their lines when you add or remove lines above them, and can be undone.</p>
<p>When the program reaches a breakpoint, the simulation stops at that instant, the MCU is selected, its Code tab opens, the line is highlighted, the bar says <i>Paused at line 8, in when U gets, at 127.2 ms</i> and the Console gets the same line. <b>Step</b> runs the next statement of this MCU. Across a <code>wait</code> the circuit runs as fast as it can until the program gets there, and after 4 seconds without a statement it stops and says the program is waiting for a time, a pin or a byte. <b>Continue</b> runs to the next breakpoint and then plays the live view. <b>Pause</b> stops at the next statement this MCU runs.</p>
<p>The <b>Variables</b> panel under the editor lists variables (the ones changed since the previous stop in orange), pins with their role, level, duty or ADC volts, buses with the last data and their state, and blocks (<code>main</code>, <code>every</code>, <code>when</code>) with the current line. It updates while paused and four times a second while running.</p>
<p>With several MCUs, each has its own breakpoints. When U2 holds the circuit, U1's bar says <i>U2 paused at line 8</i> with a <b>Show U2</b> link, and Continue or Step lets the held MCU carry on first. Stopping does not change the waveform: the rest of the instant runs after you resume, with no shift in time.</p>
<h3>Export to Arduino or STM32</h3>
<p>The <b>Export</b> box in the Code tab saves a program in the Arduino style as an Arduino sketch (<code>.ino</code>) or an STM32 HAL file (<code>main_app.c</code>) with the same pin names. It is a starting point, not a finished firmware. Board pin numbers the chip does not give, the PWM frequency, the ADC and the timers are marked <code>TODO</code> where the chip needs a choice. A program in the line style is refused: it has no braces to carry over. The output has been read by eye and has not been compiled.</p>
<h3>Templates and examples</h3>
<p>The <b>Template…</b> list on the Code tab fills the code box with a ready program. Wire the pins as the first comment line says.</p>
${tbl(['Template', 'What it does'], [
  ['Blink', 'Toggles an LED every 500 ms.'],
  ['Button to LED', 'A push button to ground on BTN with the internal pull-up lights an LED.'],
  ['Pot to PWM fan', 'The ADC reading of a pot sets a 25 kHz PWM duty.'],
  ['Read a sensor and print it', 'Prints an analog sensor in volts and counts every 100 ms.'],
  ['I2C OLED text', 'Starts an SSD1306 at 0x3C and writes HELLO. Needs the pull-ups.'],
  ['SPI DAC sweep', 'Sweeps an SPI digital potentiometer wired as a DAC.'],
  ['Two MCUs on UART', 'The sender. The receiver is in the comments, to paste into the second MCU.'],
  ['Two MCUs on CAN', 'Node A sends the button state. Node B’s code is in the comments.'],
])}
<p>Seven circuits in <b>Examples > Digital control</b> run these programs with the parts around them:</p>
${tbl(['Example', 'Shows'], [
  ['MCU blink', 'The smallest program. R1 limits the LED current.'],
  ['MCU button to LED', 'A switch to ground with the internal pull-up. Delete <code>pullup</code> to see the floating warning.'],
  ['MCU pot to PWM fan', 'ADC to 25 kHz PWM to a logic-level MOSFET and a 12 V fan with a flyback diode.'],
  ['Two MCUs over UART', 'U1 sends its pot as a byte at 9600 baud. U2 sets an LED brightness and prints the value.'],
  ['MCU writes text to an I2C OLED', 'The SSD1306 start-up and the text HELLO. R1 and R2 are the pull-ups.'],
  ['Two MCUs on a CAN bus', 'Two MCUs through 3V3 transceivers, terminations, a button and an LED, frames acknowledged.'],
  ['MCU reads an I2C real-time clock', 'Starts a DS1307-style RTC at 12:30:00 and prints the time every second.'],
])}
<h3>Parameters</h3>
<p>The part\’s own settings, set in the inspector\’s <b>Parameters</b> (the first three also on the Code tab), or in <b>All parameters</b>.</p>
${params([
  ['DAC full scale (supply)', 'vdd', 'V', '3.3', '> 0', P, 'The supply that the logic levels, the ADC and the DAC are measured against. It’s the DAC full scale.'],
  ['Loop tick', 'tick', 's', '1 ms', '> 0', P, 'How long a loop pass that waits for nothing lasts.'],
  ['Pin resistance', 'rout', 'Ω', '25', '> 0', P, 'Output resistance of a push-pull pin.'],
  ['Edge time', 'tr', 's', '10 ns', '≥ 0', 'Default, file', 'Output rise and fall time.'],
  ['Pull resistance', 'r_pull', 'Ω', '40 kΩ', '> 0', 'Default, file', 'The internal pull-up or pull-down.'],
  ['DAC output resistance', 'rdac', 'Ω', '100', '> 0', 'Default, file', ''],
  ['Pin current warning', 'imax', 'A', '25 mA', '> 0', 'Default, file', 'Above this for 10 µs: <code>W_MCU_PIN</code>.'],
  ['Brown-out voltage', 'vbor', 'V', '1.8', '> 0', 'Default, file', 'Below it the program stops.'],
  ['Supply current', 'idd', 'A', '10 mA', '≥ 0', 'Default, file', 'Drawn from VDD to GND.'],
  ['Program', 'code', 'text', 'empty', '', 'Code tab', 'The program, in the MCU language.'],
])}
<h3>What is not emulated</h3>
<p>Real microcontrollers have these. The model does not:</p>
${tbl(['Not emulated', 'Instead'], [
  ['Watchdog, sleep modes, DMA', 'Use <code>every</code> and <code>wait</code>.'],
  ['The RTC calendar inside the MCU', 'Use an RTC chip on I²C.'],
  ['Input capture, quadrature encoder mode', 'Use <code>when PIN changes</code> and count in a variable.'],
  ['ADC triggered by PWM', 'Sample in an <code>every</code> block.'],
  ['USB, Ethernet', 'Not available.'],
  ['I²C and SPI target (slave) mode', 'The MCU is always the master.'],
  ['CAN arbitration between senders that start together, remote and extended frames', 'Standard data frames only.'],
  ['UART parity and 2 stop bits, SPI modes 1 to 3, I²C clock stretching', 'Fixed at 8N1 and mode 0.'],
])}
${note('Simple code, real pins.', 'The code is simpler than real firmware on purpose. The pins are not simplified. A missing pull-up, a floating input or an overloaded pin causes the same trouble here as on a bench, and a warning says what to add.')}
`;
