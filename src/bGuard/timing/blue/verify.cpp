#include "joint.hpp"
// All scores use integer rounding away from the excluded decision.
// Input laws, hidden-cohort weights and the daily schedule are fixed.
// See README.md for the policy and the per-stage stopping allowance.
using T = uint32_t;
constexpr T D = T(1) << 30;
constexpr int first[] = {0, 50, 100, 150, 300}, endAt[] = {50, 100, 150, 300, 450};
const Grid inv({B, P - 1, Y - 1});
struct Atom {
  int offset;
  T p;
};
struct Scores {
  T v[2];
};
struct Cell {
  T stamp, phi, value[5];
};
struct Eval {
  int n = inv.n, day, cohort;
  vector<T> p, valid, g;
  vector<Atom> law;
  vector<Cell> cache;
  T stamp = 0, fee = 0;
  int upA, upB;
  bool live[5];
  Eval() : p(601 * n), valid(n), g(450), cache(601 * n) {
    fill_n(&p[600 * n], n, D);
    for (int s = 599; s >= 0; s--)
      inv.visit([&](int i, U u) {
        T best = 0;
        for (int k = 0; k < 3; k++)
          if (u[k])
            best = max(best, one(s, i, k));
        p[s * n + i] = best;
      });
  }
  T one(int s, int i, int k) {
    auto [a, G, m] = E[s][k];
    int j = i - inv.step(k);
    return (a * p[G * n + j] + (1000 - a) * p[m * n + j]) / 1000;
  }
  Cell &cell(int s, int i) {
    auto &v = cache[s * n + i];
    if (v.stamp != stamp) {
      v.stamp = stamp;
      v.phi = UINT32_MAX;
      fill_n(v.value, 5, UINT32_MAX);
    }
    return v;
  }
  T phi(int s, int i) {
    T &v = cell(s, i).phi;
    if (v != UINT32_MAX)
      return v;
    I z = 0;
    auto src = p.data() + s * n + i;
    for (auto &x : law)
      z += I(x.p) * src[x.offset];
    return v = T(z >> 30);
  }
  // An allowance paid once per trajectory, even if the policy never aborts.
  T cover() const { return cohort == 0 ? ceildiv(Z(D) * 8, 1000) : 0; }
  // One target stage, one candidate stop day, all inventory to date.
  T solve(int s, int i, int t) {
    if (s >= endAt[t])
      return 0;
    if (i == 0)
      return s >= first[t] ? g[s] : 0;
    T &q = cell(s, i).value[t];
    if (q != UINT32_MAX)
      return q;
    U u = inv.at(i);
    if (s >= first[t]) {
      int y = s + 2 * u[0] + 5 * u[1] + 10 * u[2];
      if (y >= endAt[t] || !g[y])
        return q = 0;
    }
    int fraction = t == 4 ? (s >= 300 ? 1000 : upB) : (s >= first[t] ? upA : 0);
    if (!valid[i])
      fraction = 0;
    T best = 0;
    for (int k = 0; k < 3; k++)
      if (u[k]) {
        auto [a, G, m] = E[s][k];
        int j = i - inv.step(k);
        T z = (a * solve(G, j, t) + (1000 - a) * solve(m, j, t) + 999) / 1000;
        if (z <= best)
          continue;
        if (fraction) {
          T x = phi(s, i), y = (a * phi(G, j) + (1000 - a) * phi(m, j) + 999) / 1000 + 64;
          if (x > y) {
            T r = T(I(x - y) * fraction / 1000);
            z = z > r ? z - r : 0;
          }
        }
        best = max(best, z);
      }
    return q = best;
  }
  void setup(int c, int d) {
    day = d;
    cohort = c;
    fee = ceildiv(Z(14 - d) * D, 400);
    upA = c == 0 ? 850 : 500;
    upB = d >= 9 && d <= 13 ? (1000 - upA) / 5 : 0;
  }
  // Conditional on today's piece residues, the remaining inventory at the
  // deadline depends only on future independent releases within the cohort.
  void prepare(const Matrix &f, int residue) {
    stamp++;
    law.clear();
    U high = {};
    vector<Atom> payoff;
    for (auto &[j, x] : f) {
      auto w = units.at(j);
      int m = inv.index(w);
      T z = T(x[residue] >> 10);
      if (z)
        payoff.push_back({m, z});
      if (z >= 4) {
        law.push_back({m, z});
        for (int k = 0; k < 3; k++)
          high[k] = max(high[k], w[k]);
      }
    }
    inv.visit([&](int i, U u) {
      for (int k = 0; k < 3; k++)
        u[k] += high[k];
      valid[i] = inv.valid(u);
    });
    for (int t = 0; t < 5; t++) {
      live[t] = false;
      for (int s = first[t]; s < endAt[t]; s++) {
        I h = 0;
        for (auto &x : payoff)
          h += I(x.p) * p[s * n + x.offset];
        T z = T(h >> 30) + cover();
        g[s] = z < fee ? fee - z : 0;
        if (g[s])
          live[t] = true;
      }
    }
  }
  // Twentieths of the first action's loss. Index 0 is reserved for the
  // unique stopping date on the all-normal path of the starting stage.
  // Each row sums to 20. These weights are only for the proof.
  T price(int j, int k) const {
    if (!j) {
      if (cohort == 0)
        return k >= 2 && k <= 9 ? 2 : k >= 10 ? 1 : 0;
      return k >= 9 ? 4 : 0;
    }
    if (cohort == 0)
      return k == 0 ? 20 : 0;
    if (cohort == 1) {
      constexpr int weights[] = {12, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 2, 3};
      return weights[k];
    }
    return k == 0 ? 5 : k >= 9 ? 3 : 0;
  }
  Scores score(int i, bool keep) {
    Scores out = {};
    for (int j = 0; j < 2; j++) {
      int s = j ? 150 : 0;
      if (day == 14) {
        out.v[j] = min(D, p[s * n + i] + 64) - one(s, i, 0);
        continue;
      }
      if (!keep) {
        out.v[j] = (D + 399) / 400 + (j ? 2 : 4) * fee;
        continue;
      }
      for (int k = 1; k <= 2; k++)
        if (inv.at(i)[k]) {
          auto [a, G, m] = E[s][k];
          int x = i - inv.step(k);
          T ac = 0, other = (one(s, i, k) + 64 + 399) / 400;
          for (int t = 0; t < 5; t++)
            if (live[t] && (j ? t >= 3 : t != 3)) {
              T z = (a * solve(G, x, t) + (1000 - a) * solve(m, x, t) + 999) / 1000;
              if (t == (j ? 3 : 0))
                ac += z;
              else
                other += z;
            }
          T delta = 0;
          if (valid[i]) {
            T hi = phi(s, i), lo = (a * phi(G, x) + (1000 - a) * phi(m, x) + 999) / 1000 + 64;
            if (hi > lo)
              delta = hi - lo;
          }
          T cut = I(delta) * price(j, 0) / 20;
          T due = other + (ac > cut ? ac - cut : 0);
          T pay = I(delta) * price(j, day) / 20;
          out.v[j] = max(out.v[j], due > pay ? due - pay : 0);
        }
    }
    return out;
  }
};
struct Sweep {
  Eval e;
  vector<Scores> cube;
  array<array<Z, 1000>, 2> tot = {};
  array<array<Z, 2>, 2> lower = {};
  Sweep() : cube(Volume) {}
  void sum(int c, int d, int f, const Law &a, const Matrix &tail) {
    e.setup(c, d);
    I known = 0;
    if (d == 1)
      for (int j = 0; j < 2; j++) {
        int all = 0;
        for (int k = 0; k <= 13; k++)
          all += e.price(j, k);
        assert(all == 20);
        const T total = e.cover();
        for (auto &v : tot[j])
          v += Z(c == 3 ? 1 : c + 1) * S * total;
      }
    vector<I> interest(inv.n);
    for (auto &v : a) {
      auto u = unpack(v.key);
      if (d == 14) {
        const U u0 = {u[0] / 10 + f, u[1] / 10 + f, u[2] / 10};
        assert(inv.valid(u0));
        for (int j = 0; j < 2; j++) {
          auto [q, G, m] = E[j ? 150 : 0][0];
          for (int l = 0; l < 2; l++)
            lower[j][l] += Z(c == 3 ? 1 : c + 1) * v.mass * e.p[(l ? G : m) * e.n + inv.index(u0)];
        }
      }
      for (int mask = 0; mask < 8; mask++) {
        U x = {u[0] / 10 + 1 + f + (mask & 1), u[1] / 10 + f + ((mask >> 1) & 1),
               u[2] / 10 + (mask >> 2)};
        assert(inv.valid(x));
        interest[inv.index(x)] += v.mass;
      }
      known += v.mass;
    }
    assert(known <= S);
    // Generate the score once for every reachable stock and residue, then
    // translate the same array for each of the 1,000 initial inventories.
    for (int r = 0; r < 1000; r++) {
      if (d < 14)
        e.prepare(tail, r);
      for (int i = 0; i < inv.n; i++)
        if (interest[i]) {
          U x = inv.at(i);
          auto score = e.score(i, interest[i] >= S / 10000000);
          for (auto &x : score.v)
            x = (x + 127) / 128;
          int z = pack(10 * (x[0] - 1 - f) + r % 10, 10 * (x[1] - f) + r / 10 % 10, 10 * x[2] + r / 100);
          cube[z] = score;
        }
    }
    array<array<I, 1000>, 2> z = {};
    for (auto &v : a) {
      I mass = v.mass;
      if (!mass)
        continue;
      const Scores *src = cube.data() + v.key;
      for (int r = 0; r < 1000; r += 10) {
        auto p = src + pack(0, r / 10 % 10, r / 100);
        for (int k = 0; k < 10; k++) {
          z[0][r + k] += I(p[k].v[0]) * mass;
          z[1][r + k] += I(p[k].v[1]) * mass;
        }
      }
    }
    I mass = known;
    for (int j = 0; j < 2; j++)
      for (int r = 0; r < 1000; r++) {
        I high = d == 14 ? D : (D + 399) / 400 + (j ? 2 : 4) * e.fee;
        tot[j][r] += (c == 3 ? 1 : c + 1) * (Z(z[j][r]) * 128 + Z(high) * (S - mass));
      }
  }
  void run() {
    array<decltype(tot), 7> phase = {};
    for (int c = 0; c < 4; c++) {

      I usable = 0;
      for (auto [key, mass] : kernels[c]) {
        auto x = unpack(key);
        if (*max_element(x.begin(), x.end()) >= 10)
          usable += mass;
      }
      assert(usable * 12 * 400 > 1000 * K);
      Law f[15][3];
      f[0][0].push_back({0, S});
      for (int d = 1; d <= 14; d++) {
        f[d][0] = step(f[d - 1][0], kernels[c]);
        for (int i = 1; i <= (d + 6) / 7; i++)
          f[d][i] = step(f[d][i - 1], kernels[4]);
      }
      // A verification may use the true cohort to upper-bound a single
      // feasible policy. Neither player observes the hidden cohort.
      int used = 0;
      for (int d = 1; d <= 13; d++) {
        e.setup(c, d);
        used += e.upB;
      }
      assert(used + e.upA <= 1000);
      for (int d = 1; d <= 14; d++) {
        map<pair<int, int>, int> groups;
        for (int h = 1; h <= 7; h++) {
          int wk = h % 7 + 1;
          int shop = (d >= h) + (d >= h + 7), fixed = (d >= wk) + (d >= wk + 7);
          groups[{shop, fixed}] |= 1 << (h - 1);
        }
        for (auto [key, mask] : groups) {
          auto [shop, fixed] = key;
          tot = {};
          sum(c, d, fixed, f[d][shop], d == 14 ? Matrix{} : post(f[14 - d][2 - shop], 2 - fixed));
          for (int h = 0; h < 7; h++)
            if (mask & (1 << h))
              for (int j = 0; j < 2; j++)
                for (int r = 0; r < 1000; r++)
                  phase[h][j][r] += tot[j][r];
        }
      }
      cerr << "cohort " << c << " done in cumulative " << elapsed() << " s" << endl;
    }
    for (int j = 0; j < 2; j++)
      for (int l = 0; l < 2; l++) {
        I minimum = I(lower[j][l] / (7 * S));
        assert(400 * minimum > 14 * I(D));
        cerr << "forced " << j << " " << l << " " << minimum << endl;
      }
    for (int h = 0; h < 7; h++)
      for (int j = 0; j < 2; j++)
        for (int r = 0; r < 1000; r++) {
          I score = ceildiv(phase[h][j][r], 7 * S);
          cout << h + 1 << " " << j << " " << r << " " << score << "\n";
        }
  }
};
#ifndef PROBE
int main() {
  load(".");
  for (int s = 0; s < 600; s++)
    for (int k = 0; k < 3; k++) {
      int t = s < 150 ? s / 50 : 3 + (s - 150) / 150, hi = t < 5 ? endAt[t] : 600;
      int n = s + (k == 0 ? 2 : k == 1 ? 5 : 10), next = hi == 150 ? 300 : hi;
      auto [a, G, m] = E[s][k];
      assert(a >= 12 && a <= 1000 && G == next && m == (n >= hi ? G : n));
    }
  Sweep x;
  x.run();
}
#endif
