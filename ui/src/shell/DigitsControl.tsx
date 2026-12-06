import { uiText, tr } from '@/locales/language';
// The Digits control of the plots (Analysis legend strip, Split, pop-outs, each live scope's header): − and + step the significant digits
// of the readouts from 3 to 9, a click on the number goes back to Auto. One shared setting (readDigits.ts says why).
import { readDigits, stepDigits, DIGITS_MIN, DIGITS_MAX } from './readDigits';
import './digits.css';

const TIP = 'Digits of the readouts: hover values, cursors, trace values and measurements. The axes add digits by themselves when you zoom in. The stored results keep every digit.';

export function DigitsControl() {
  const d = readDigits.value;
  const set = (v: number) => { readDigits.value = v; };
  return (
    <span class="dig-ctl" role="group" aria-label={tr("Readout digits")} title={TIP}>
      <button class="dig-b" aria-label={tr("Fewer digits")} title={tr("Fewer digits")} disabled={d === DIGITS_MIN} onClick={() => set(stepDigits(d, -1))}>−</button>
      <button class={'dig-v' + (d ? ' set' : '')} aria-label={d ? uiText("{1} significant digits, click for Auto", d) : uiText("Digits Auto")} title={d ? uiText("{1} significant digits. Click for Auto", d) : `Auto: 4 significant digits in hover values and trace values, 3 in tables. Use − and + to choose ${DIGITS_MIN} to ${DIGITS_MAX}`}
        onClick={() => set(0)} onWheel={e => { e.preventDefault(); set(stepDigits(d, e.deltaY < 0 ? 1 : -1)); }}>
        <span class="dig-l">{tr("Digits")}</span>{d ? d : uiText("Auto")}
      </button>
      <button class="dig-b" aria-label={tr("More digits")} title={tr("More digits")} disabled={d === DIGITS_MAX} onClick={() => set(stepDigits(d, 1))}>+</button>
    </span>
  );
}
