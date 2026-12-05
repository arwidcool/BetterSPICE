// Microcontroller examples written in the MCU language (docs/MCU_PERIPHERALS.md). The generic `mcu` part takes its
// pins from the program's `pin` / `bus` declarations; every pin gets a short stub with a net label.

const cat = 'Digital control';

/** Stubs with net labels (or a ground symbol for net 0) on the named pins of a placed multi-pin part. */
function stubs(c, id, nets, len = 2) {
  const ends = {};
  const part = c.byId.get(id);
  const xs = part.pins.map(q => q[0]), ys = part.pins.map(q => q[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  for (const [pin, net] of Object.entries(nets)) {
    const q = c.pin(id, pin.toLowerCase());
    const d = q[0] === x0 ? [-1, 0] : q[0] === x1 ? [1, 0] : q[1] === y0 ? [0, -1] : [0, 1];
    const e = [q[0] + d[0] * len, q[1] + d[1] * len];
    c.wire(q, e);
    ends[pin] = e;
    if (net === 0) c.gnd(e); else c.label(net, e);
  }
  return ends;
}

/** Two-pin part between two labelled nets, drawn downwards from `a` (net 0 = ground at the bottom end). */
function down(c, id, type, a, top, bottom, p, variant, len = 4) {
  c.two(id, type, a, 'd', len, p, variant);
  const b = [a[0], a[1] + len];
  c.wire([a[0], a[1] - 1], a); c.wire(b, [b[0], b[1] + 1]);
  if (top === 0) c.gnd([a[0], a[1] - 1]); else c.label(top, [a[0], a[1] - 1]);
  if (bottom === 0) c.gnd([b[0], b[1] + 1]); else c.label(bottom, [b[0], b[1] + 1]);
}

/** 3.3 V supply on net 3V3. */
function supply(c, x = 2, y = 2, v = 3.3, net = '3V3', id = 'V1') {
  down(c, id, 'vdc', [x, y], net, 0, { v });
}

/** A generic MCU running `code` at `origin`, VDD on 3V3 and GND on ground; `nets` maps the declared pins to nets. */
function mcu(c, id, origin, code, nets) {
  c.sym(id, 'mcu', origin, 'r', { code: code.join('\n') + '\n' });
  return stubs(c, id, { VDD: '3V3', GND: 0, ...nets });
}

const LED = { color: 'red' };

export default function (def) {
  def({ slug: 'mcu-blink', category: cat, name: 'MCU blink (MCU language)',
    description: 'The smallest program: LED toggles every 500 ms. The pin LED is declared in the code (pin LED out) and appears on the chip. R1 limits the LED current to about 4 mA. Open the Code tab of U1 to edit it.',
    sim: { dt: 1e-4, speed: 1, vRange: 3.3, simulate: { stop: 2, maxStep: 1e-3 } } }, c => {
    supply(c);
    mcu(c, 'U1', [16, 10], [
      '# Blink: LED -> R1 -> D1 -> GND',
      'pin LED out',
      '',
      'loop',
      '  LED toggle',
      '  wait 500ms',
      'end',
    ], { LED: 'LED' });
    down(c, 'R1', 'res', [28, 6], 'LED', 'A', { r: 330 });
    down(c, 'D1', 'led', [28, 14], 'A', 0, LED);
    c.v('V LED pin', [28, 5]).i('I LED', 'D1');
  });

  def({ slug: 'mcu-button-led', category: cat, name: 'MCU button to LED with the internal pull-up',
    description: 'SW1 pulls BTN to ground. The internal pull-up (pin BTN in pullup) holds it high otherwise, so the input never floats. Press SW1 in the live view: the LED follows within 10 ms. Delete "pullup" from the code to see the floating-input warning.',
    sim: { dt: 1e-4, speed: 1, vRange: 3.3, simulate: { stop: 0.1, maxStep: 1e-3 } } }, c => {
    supply(c);
    mcu(c, 'U1', [16, 10], [
      '# Button to LED: SW1 from BTN to GND, no external resistor needed',
      'pin BTN in pullup',
      'pin LED out',
      '',
      'loop',
      '  if BTN is low',
      '    LED on',
      '  else',
      '    LED off',
      '  end',
      '  wait 10ms',
      'end',
    ], { BTN: 'BTN', LED: 'LED' });
    down(c, 'SW1', 'sw', [4, 14], 'BTN', 0, { ron: 0.05 }, 'push_no');
    down(c, 'R1', 'res', [28, 6], 'LED', 'A', { r: 330 });
    down(c, 'D1', 'led', [28, 14], 'A', 0, LED);
    c.v('V BTN', [4, 13]).i('I LED', 'D1');
  });

  def({ slug: 'mcu-pot-pwm-fan', category: cat, name: 'MCU pot to PWM fan speed',
    description: 'The ADC reads the pot wiper (0 to 3.3 V) and sets the duty of a 25 kHz PWM: FAN = POT / 3.3 V. M1 switches the 12 V fan, D1 catches the motor current at turn-off. Turn RV1 and watch the duty and the fan current follow.',
    sim: { dt: 1e-6, speed: 0.02, vRange: 12, simulate: { stop: 0.1, maxStep: 4e-6 } } }, c => {
    supply(c);
    down(c, 'V2', 'vdc', [40, 2], 'V12', 0, { v: 12 });
    c.add('RV1', 'pot', [[2, 20], [6, 20], [4, 18]], { r: 10000, pos: 0.5 });
    stubs(c, 'RV1', { a: 0, b: '3V3', wiper: 'POT' });
    mcu(c, 'U1', [16, 14], [
      '# Pot to PWM fan: the duty follows the wiper voltage',
      'pin POT analog',
      'pin FAN pwm 25kHz',
      '',
      'loop',
      '  FAN = POT / 3.3V',
      '  wait 5ms',
      'end',
    ], { POT: 'POT', FAN: 'PWM' });
    c.two('RG', 'res', [26, 22], 'r', 4, { r: 100 });
    c.wire([24, 22], [26, 22]); c.label('PWM', [24, 22]);
    c.sym('M1', 'nmos', [33, 22], 'r', { vto: 1.5, kp: 11.4, lambda: 0.01, bodyDiode: 1, cgs: 1.5e-9, cgd: 1.5e-10 }, 'power');
    c.wire([30, 22], c.pin('M1', 'g'));
    const dr = c.pin('M1', 'd'), so = c.pin('M1', 's');
    c.wire(so, [so[0], so[1] + 1]); c.gnd([so[0], so[1] + 1]);
    c.wire(dr, [dr[0], dr[1] - 2]); c.label('DRAIN', [dr[0], dr[1] - 2]);
    down(c, 'M2', 'dcmotor', [44, 10], 'V12', 'DRAIN', { v_rated: 12, rpm_noload: 3000, i_stall: 1, tau_mech: 0.01 }, 'fan');
    down(c, 'D1', 'diode', [50, 10], 'DRAIN', 'V12', { is: 1e-5, n: 1.1, rs: 0.05, bv: 40, cj0: 1.1e-10 }, 'schottky');
    c.v('V POT', [4, 16]).v('V PWM', [24, 22]).i('I fan', 'M2');
  });

  def({ slug: 'mcu-uart-two-mcus', category: cat, name: 'Two MCUs over UART',
    description: 'U1 reads its pot and sends one byte (0 to 255) at 9600 baud every 20 ms. U2 receives it (when U gets) and sets its LED brightness with a 1 kHz PWM, printing each new value to the Console. TX of each chip goes to RX of the other. The lines idle high.',
    sim: { dt: 2e-6, speed: 0.05, vRange: 3.3, simulate: { stop: 0.1, maxStep: 1e-5 } } }, c => {
    supply(c);
    c.add('RV1', 'pot', [[2, 20], [6, 20], [4, 18]], { r: 10000, pos: 0.5 });
    stubs(c, 'RV1', { a: 0, b: '3V3', wiper: 'POT' });
    const u1 = mcu(c, 'U1', [16, 14], [
      '# Sender: one byte per 20 ms',
      'bus U uart TX RX 9600',
      'pin POT analog',
      '',
      'loop',
      '  send U round(POT / 3.3V * 255)',
      '  wait 20ms',
      'end',
    ], { TX: 'U1TX', RX: 'U2TX', POT: 'POT' });
    mcu(c, 'U2', [40, 14], [
      '# Receiver: LED brightness from the byte',
      'bus U uart TX RX 9600',
      'pin LED pwm 1kHz',
      'last = -1',
      '',
      'when U gets',
      '  LED = U.byte / 255',
      '  if U.byte != last',
      '    print "got" U.byte',
      '    last = U.byte',
      '  end',
      'end',
    ], { TX: 'U2TX', RX: 'U1TX', LED: 'LED' });
    down(c, 'R1', 'res', [54, 6], 'LED', 'A', { r: 330 });
    down(c, 'D1', 'led', [54, 14], 'A', 0, LED);
    c.v('V TX', u1.TX).i('I LED', 'D1');
  });

  def({ slug: 'mcu-i2c-oled', category: cat, name: 'MCU writes text to an I2C OLED',
    description: 'U1 initialises an SSD1306 at address 0x3C and writes HELLO in a 5×7 font (send OLED 0x3C 0x40 font "HELLO"). SDA and SCL are open-drain: R1 and R2 pull them up (the display model is the bare panel: its r_pull is switched off, because a real OLED module carries its own 4.7 kΩ pull-ups, which would make R1 and R2 redundant). Delete a pull-up and the transfer fails with a diagnostic (W_MCU_BUS: SDA sits at 1.1 V when released).',
    sim: { dt: 2e-7, speed: 1e-3, vRange: 3.3, simulate: { stop: 4e-3, maxStep: 5e-7 } } }, c => {
    supply(c);
    mcu(c, 'U1', [16, 12], [
      '# SSD1306 OLED at 0x3C; SDA and SCL need pull-ups',
      'bus OLED i2c SDA SCL 400kHz',
      '',
      'send OLED 0x3C 0x00 0x8D 0x14 0x20 0x00 0xAF   # charge pump on, horizontal mode, display on',
      'send OLED 0x3C 0x40 font "HELLO"',
      'if OLED.ack == 0',
      '  print "no answer from the OLED: check the address and the pull-ups"',
      'else',
      '  print "text written"',
      'end',
    ], { SDA: 'SDA', SCL: 'SCL' });
    down(c, 'R1', 'res', [30, 4], '3V3', 'SDA', { r: 4700 });
    down(c, 'R2', 'res', [34, 4], '3V3', 'SCL', { r: 4700 });
    c.sym('U2', 'display', [46, 12], 'r', { r_pull: 1e12 }, 'oled_i2c'); // the bare panel: a real module has its own 4.7 k pull-ups, which would hide R1 and R2
    stubs(c, 'U2', { GND: 0, VCC: '3V3', SCL: 'SCL', SDA: 'SDA' });
    c.v('V SDA', [30, 9]).v('V SCL', [34, 9]);
  });

  def({ slug: 'mcu-can-two-nodes', category: cat, name: 'Two MCUs on a CAN bus',
    description: 'U1 sends a standard frame (id 0x100: button state and a counter) every 10 ms through transceiver X1. U2 receives it through X2 (when CAN gets), acknowledges it in the ACK slot and lights its LED while SW1 is pressed. RT1 and RT2 are the 120 Ω bus terminations.',
    sim: { dt: 2e-7, speed: 2e-3, vRange: 3.3, simulate: { stop: 0.03, maxStep: 5e-7 } } }, c => {
    supply(c);
    const u1 = mcu(c, 'U1', [16, 14], [
      '# Node A: button state and a counter, 0x100, every 10 ms',
      'bus CAN can TX RX 500k',
      'pin BTN in pullup',
      'n = 0',
      '',
      'loop',
      '  send CAN 0x100 (BTN is low) * 255 n',
      '  n = (n + 1) % 256',
      '  wait 10ms',
      'end',
    ], { TX: 'TXA', RX: 'RXA', BTN: 'BTN' });
    down(c, 'SW1', 'sw', [4, 16], 'BTN', 0, { ron: 0.05 }, 'push_no');
    c.sym('X1', 'can', [30, 30], 'r', {}, '3v3');
    stubs(c, 'X1', { D: 'TXA', R: 'RXA', GND: 0, VCC: '3V3', RS: 0, CANL: 'CANL', CANH: 'CANH' });
    c.sym('X2', 'can', [52, 30], 'r', {}, '3v3');
    stubs(c, 'X2', { D: 'TXB', R: 'RXB', GND: 0, VCC: '3V3', RS: 0, CANL: 'CANL', CANH: 'CANH' });
    down(c, 'RT1', 'res', [40, 40], 'CANH', 'CANL', { r: 120 });
    down(c, 'RT2', 'res', [62, 40], 'CANH', 'CANL', { r: 120 });
    mcu(c, 'U2', [52, 12], [
      '# Node B: LED from the button byte; prints every 50th frame',
      'bus CAN can TX RX 500k',
      'pin LED out',
      '',
      'when CAN gets',
      '  if CAN.id == 0x100',
      '    LED = CAN.byte(0) > 127',
      '    if CAN.byte(1) % 50 == 0',
      '      print "frame" CAN.byte(1) "button" CAN.byte(0)',
      '    end',
      '  end',
      'end',
    ], { TX: 'TXB', RX: 'RXB', LED: 'LED' });
    down(c, 'R1', 'res', [66, 4], 'LED', 'A', { r: 330 });
    down(c, 'D1', 'led', [66, 12], 'A', 0, LED);
    c.v('V CANH', [40, 39]).v('V TXA', u1.TX).i('I LED', 'D1');
    // the Logic tab decodes U1's RX (the bus as U1 reads it, with U2's acknowledge); read by ui/src/logic/saved.ts
    const build = c.build.bind(c);
    c.build = () => ({ ...build(), logic: { decoders: [{ kind: 'can', ch: { line: 'U1.RX' }, can: { rate: 500000, samplePoint: 0.7 } }] } });
  });
  def({ slug: 'mcu-i2c-rtc-clock', category: cat, name: 'MCU reads an I2C real-time clock',
    description: 'U1 starts the DS1307-style RTC U2 at 12:30:00 (writing the seconds register clears its clock-halt bit), then reads the BCD time registers once a second and prints the time to the Console. SDA and SCL share the 4.7 kΩ pull-ups R1 and R2.',
    sim: { dt: 1e-5, speed: 0.5, vRange: 3.3, simulate: { stop: 3.5, maxStep: 2e-5 } } }, c => {
    supply(c);
    mcu(c, 'U1', [16, 12], [
      '# DS1307-style RTC at 0x68: registers 0, 1, 2 = seconds, minutes, hours in BCD',
      'bus RTC i2c SDA SCL 100kHz',
      'send RTC 0x68 0 0x00 0x30 0x12   # pointer 0, then 00 s, 30 min, 12 h: the clock starts',
      'wait 500ms                        # read between two ticks of the clock',
      '',
      'loop',
      '  send RTC 0x68 0                 # set the register pointer to 0',
      '  read RTC 0x68 3 into t          # seconds, minutes, hours',
      '  s = (RTC.byte(0) >> 4) * 10 + (RTC.byte(0) & 15)',
      '  m = (RTC.byte(1) >> 4) * 10 + (RTC.byte(1) & 15)',
      '  h = (RTC.byte(2) >> 4) * 10 + (RTC.byte(2) & 15)',
      '  print "time" h "h" m "min" s "s"',
      '  wait 1s',
      'end',
    ], { SDA: 'SDA', SCL: 'SCL' });
    down(c, 'R1', 'res', [30, 4], '3V3', 'SDA', { r: 4700 });
    down(c, 'R2', 'res', [34, 4], '3V3', 'SCL', { r: 4700 });
    c.sym('U2', 'chip', [48, 12], 'r', {}, 'rtc');
    stubs(c, 'U2', { VCC: '3V3', GND: 0, VBAT: '3V3', SDA: 'SDA', SCL: 'SCL' });
    c.v('V SDA', [30, 9]).v('V SCL', [34, 9]);
  });
}
