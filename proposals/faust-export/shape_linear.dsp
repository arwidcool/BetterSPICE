// Shape of a generated linear state-space model (2 states, dummy numbers).
import("stdfaust.lib");
a00 = 0.95; a01 = 0.02; a10 = -0.03; a11 = 0.90;
b0 = 0.01; b1 = 0.02; g0 = 0.5; g1 = 0.3; h = 0.1;
// x[n] = A x[n-1] + B u[n],  y[n] = G x[n-1] + H u[n]
step(x0, x1, u) = x0n, x1n, y
with {
  x0n = a00*x0 + a01*x1 + b0*u;
  x1n = a10*x0 + a11*x1 + b1*u;
  y   = g0*x0 + g1*x1 + h*u;
};
process = step ~ (_, _) : (!, !, _);
