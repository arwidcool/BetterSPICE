// Hand-written model of examples/audio/overdrive-diode-clipping-stage.bsc,
// the shape a BetterSPICE "Export Faust" could generate.
// U1 ideal (gain 1e5 neglected): V- = IN, so the current IN/RG flows from OUT
// through RF in parallel with D1/D2 (antiparallel, engine defaults IS=1e-14, N=1).
// Nonlinear port: v = OUT - IN, solve v/RF + 2*IS*sinh(v/VT) = IN/RG.
import("stdfaust.lib");
declare name "overdrive-diode-clipping-stage";

RF = 100e3; RG = 4.7e3;
IS = 1e-14; N = 1; VT = N * 0.025865;   // 27 C

f(u, v)  = v/RF + 2*IS*ma.sinh(v/VT) - u/RG;
df(v)    = 1/RF + 2*IS/VT*ma.cosh(v/VT);
// damped Newton step (|dv| <= 2 VT, like SPICE junction limiting)
step(u, v) = v - max(-2*VT, min(2*VT, f(u, v)/df(v)));
// warm start from the previous sample's solution, 6 iterations
solve(vprev, u) = vprev : seq(k, 6, step(u));

process = _ <: _, (solve ~ _) : +;
