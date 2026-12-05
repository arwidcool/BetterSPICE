// Shape of a generated DK model: 2 states, 1 nonlinear port (diode pair), dummy numbers.
import("stdfaust.lib");
a00 = 0.95; a01 = 0.02; a10 = -0.03; a11 = 0.90;
b0 = 0.01; b1 = 0.02; c0 = -50; c1 = 20;
d0 = 0.4; d1 = 0.1; e = 1.0; f = -1000;
g0 = 0.5; g1 = 0.3; h = 0.1; k = -200;
IS = 1e-14; VT = 0.025865;
id(v)  = 2*IS*ma.sinh(v/VT);
gd(v)  = 2*IS/VT*ma.cosh(v/VT);
// solve r(v) = p + f*id(v) - v = 0, damped Newton
newton(p, v) = v - max(-2*VT, min(2*VT, (p + f*id(v) - v)/(f*gd(v) - 1)));
step(x0, x1, vprev, u) = x0n, x1n, v, y
with {
  p   = d0*x0 + d1*x1 + e*u;
  v   = vprev : seq(n, 6, newton(p));
  i   = id(v);
  x0n = a00*x0 + a01*x1 + b0*u + c0*i;
  x1n = a10*x0 + a11*x1 + b1*u + c1*i;
  y   = g0*x0 + g1*x1 + h*u + k*i;
};
process = step ~ (_, _, _) : (!, !, !, _);
