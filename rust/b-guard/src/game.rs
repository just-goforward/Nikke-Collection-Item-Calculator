use crate::{Result, Units, TERMINAL};

const SR_START: usize = 150;
const SR_FIVE: usize = 300;
const GREAT: [[[usize; 15]; 3]; 2] = [
    [
        [
            176, 208, 240, 272, 400, 160, 192, 224, 272, 400, 144, 176, 224, 272, 400,
        ],
        [
            550, 650, 750, 850, 1000, 500, 600, 700, 850, 1000, 450, 550, 700, 850, 1000,
        ],
        [1000; 15],
    ],
    [
        [
            36, 59, 78, 113, 150, 22, 33, 49, 76, 125, 12, 22, 31, 47, 100,
        ],
        [
            110, 198, 287, 413, 550, 80, 120, 180, 280, 500, 54, 99, 144, 216, 450,
        ],
        [
            250, 400, 550, 750, 1000, 200, 300, 450, 700, 1000, 150, 275, 400, 600, 1000,
        ],
    ],
];

pub(crate) fn encode(grade: &str, level: usize, exp: usize) -> Result<usize> {
    let (start, width) = match grade {
        "R" => (0, 10),
        "SR" => (SR_START, 30),
        _ => return Err("invalid_grade"),
    };
    if level > 15 {
        return Err("invalid_level");
    }
    if !exp.is_multiple_of(100) || exp >= width * 100 || (level == 15 && exp != 0) {
        return Err("invalid_exp");
    }
    if start == 0 && level == 15 {
        return Ok(SR_FIVE);
    }
    Ok(start + level * width + exp / 100)
}

pub(crate) const fn edge(s: usize, k: usize) -> [usize; 3] {
    if s == TERMINAL {
        return [0, TERMINAL, TERMINAL];
    }
    let (grade, level, block) = if s < SR_START {
        (0, s / 10, 50)
    } else {
        (1, (s - SR_START) / 30, 150)
    };
    let boundary = (s / block + 1) * block;
    let great = if boundary == SR_START {
        SR_FIVE
    } else {
        boundary
    };
    let gain = s + [2, 5, 10][k];
    let normal = if gain >= boundary { great } else { gain };
    [GREAT[grade][k][level], great, normal]
}

pub(crate) fn same_level(s: usize, n: usize) -> bool {
    let width = if s < SR_START { 10 } else { 30 };
    s / width == n / width
}

pub(crate) fn min_positive(s: usize) -> usize {
    if s < SR_START {
        5 - s / 50
    } else {
        4 - s / 150
    }
}

// Worst successors are monotone on each grade route. Inserting another kit
// cannot extend the all-worst sequence of uses of k.
pub(crate) static CAPS: [Units; TERMINAL + 1] = {
    let mut caps = [[0; 3]; TERMINAL + 1];
    let mut s = TERMINAL;
    while s > 0 {
        s -= 1;
        let mut k = 0;
        while k < 3 {
            let [p, g, n] = edge(s, k);
            let worst = if p == 1000 { g } else { n };
            caps[s][k] = 1 + caps[worst][k];
            k += 1;
        }
    }
    caps
};

pub(crate) fn cap(s: usize, u: Units) -> Units {
    let [b, p, y] = CAPS[s];
    [u[0].min(b), u[1].min(p), u[2].min(y)]
}

pub(crate) fn exponent(s: usize, u: Units) -> usize {
    let [b, p, y] = cap(s, u);
    // Normal blue is always possible and makes the least progress in every block.
    (b + p + y).min(CAPS[s][0])
}

pub(crate) fn first_depletion(initial: Units, left: Units, k: usize) -> bool {
    left[k] == 1 && !(0..3).any(|j| initial[j] > 0 && left[j] == 0)
}

// After reserving finishers, full blocks need multiples of ten. Only the
// partial block can need 1 or 3, the two gaps in sums of twos and fives.
fn additive(d: isize) -> isize {
    if d < 5 {
        d + (d & 1)
    } else {
        d
    }
}

fn sr(mut d: isize, extra: isize, mut credit: isize) -> bool {
    // A yellow covers 30 in the last SR level, but only 10 elsewhere.
    credit += extra * if extra > 0 { 10 } else { 30 };
    if extra > 0 && d > 10 {
        credit -= 10;
        d = (d - 30).max(0);
    }
    credit >= additive(d)
}

fn rare(mut d: isize, extra: isize, mut purple: isize, mut credit: isize) -> bool {
    if extra <= 0 {
        // Each full R block without a yellow costs 50, less a final purple bonus.
        credit += 50 * extra + 5 * purple.min(-extra);
        purple += extra;
    } else {
        // The first two spare yellows can finish SR blocks after promotion.
        let (value, cost) = if extra <= 2 {
            (30 * extra, 30)
        } else {
            (40 + 10 * extra, 10)
        };
        credit += value;
        if credit >= cost {
            return true;
        }
    }
    if purple > 0 && d > 5 {
        credit -= 5;
        d = (d - 10).max(0);
    }
    credit >= additive(d)
}

fn completion<const MASK: bool>(s: usize, u: Units) -> u8 {
    if s == TERMINAL {
        return u8::from(!MASK);
    }
    let [b, p, y] = cap(s, u).map(|n| n as isize);
    let r = s < SR_START;
    let (left, block) = if r {
        (SR_START - s, 50)
    } else {
        (TERMINAL - s, 150)
    };
    let full = ((left - 1) / block) as isize;
    let d = left as isize - full * block as isize;
    let extra = y - full;
    let credit = 2 * b + 5 * p - if r { 300 } else { 120 * full };
    let enough = |distance, yellows, purples, points| {
        if r {
            rare(distance, yellows, purples, points)
        } else {
            sr(distance, yellows, points)
        }
    };
    if !MASK {
        return u8::from(enough(d, extra, p, credit));
    }
    let after_purple = if r && d <= 10 { 0 } else { (d - 5).max(0) };
    let after_yellow = if r || d <= 30 { 0 } else { d - 10 };
    u8::from(b > 0 && enough((d - 2).max(0), extra, p, credit - 2))
        | (u8::from(p > 0 && enough(after_purple, extra, p - 1, credit - 5)) << 1)
        | (u8::from(y > 0 && enough(after_yellow, extra - 1, p, credit)) << 2)
}

pub(crate) fn certain(s: usize, u: Units) -> bool {
    completion::<false>(s, u) != 0
}

pub(crate) fn certain_mask(s: usize, u: Units) -> u8 {
    completion::<true>(s, u)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_validates_before_promotion_or_terminal() {
        assert_eq!(encode("R", 14, 900), Ok(149));
        assert_eq!(encode("R", 15, 0), Ok(300));
        assert_eq!(encode("SR", 5, 0), Ok(300));
        assert_eq!(encode("SR", 14, 2900), Ok(599));
        assert_eq!(encode("SR", 15, 0), Ok(TERMINAL));
        assert_eq!(encode("", 15, 0), Err("invalid_grade"));
        assert_eq!(encode("SR", usize::MAX, 0), Err("invalid_level"));
        for (grade, level, exp) in [
            ("R", 0, 1000),
            ("SR", 0, 3000),
            ("R", 5, 1),
            ("R", 15, 100),
            ("SR", 15, 100),
        ] {
            assert_eq!(encode(grade, level, exp), Err("invalid_exp"));
        }
    }

    #[test]
    fn edges_discard_block_overflow_and_skip_sr_zero_to_four_on_promotion() {
        assert_eq!(edge(47, 0), [400, 50, 49]);
        assert_eq!(edge(49, 0), [400, 50, 50]);
        assert_eq!(edge(140, 1), [1000, 300, 145]);
        assert_eq!(edge(149, 0), [400, 300, 300]);
        assert_eq!(edge(150, 2), [250, 300, 160]);
        assert_eq!(edge(299, 1), [550, 300, 300]);
        assert_eq!(edge(599, 2), [1000, 600, 600]);
        assert_eq!(edge(600, 0), [0, 600, 600]);
        assert!(same_level(140, 149));
        assert!(!same_level(149, 300));
        assert!(same_level(150, 179));
        assert!(!same_level(179, 180));
    }

    #[test]
    fn caps_and_depth_match_all_positive_branches() {
        let mut caps = [[0; 3]; TERMINAL + 1];
        let mut longest = [0; TERMINAL + 1];
        let mut shortest = [0; TERMINAL + 1];
        for s in (0..TERMINAL).rev() {
            shortest[s] = usize::MAX;
            for k in 0..3 {
                let [p, g, n] = edge(s, k);
                assert!((1..=1000).contains(&p) && s < n && n <= g && g <= TERMINAL);
                for (mass, child) in [(p, g), (1000 - p, n)] {
                    if mass == 0 {
                        continue;
                    }
                    longest[s] = longest[s].max(1 + longest[child]);
                    shortest[s] = shortest[s].min(1 + shortest[child]);
                    for j in 0..3 {
                        caps[s][j] = caps[s][j].max(caps[child][j] + usize::from(k == j));
                    }
                }
            }
        }
        for s in 0..=TERMINAL {
            assert_eq!(cap(s, [usize::MAX; 3]), caps[s]);
            assert_eq!(exponent(s, [usize::MAX; 3]), longest[s]);
            assert_eq!(exponent(s, [0, 0, usize::MAX]), caps[s][2]);
            assert_eq!(min_positive(s), shortest[s]);
        }
    }

    #[test]
    fn completion_and_each_first_kit_switch_at_the_worst_branch_threshold() {
        let count = |k: usize| CAPS.iter().map(|u| u[k]).max().unwrap() + 1;
        let (purples, yellows) = (count(1), count(2));
        let at = |s, p, y| (s * purples + p) * yellows + y;
        let mut need = vec![0usize; (TERMINAL + 1) * purples * yellows];
        assert!(certain(TERMINAL, [0; 3]));
        assert_eq!(certain_mask(TERMINAL, [usize::MAX; 3]), 0);
        for s in (0..TERMINAL).rev() {
            let [blue, purple, yellow] = [0, 1, 2].map(|k| {
                let [prob, g, n] = edge(s, k);
                if prob == 1000 {
                    g
                } else {
                    n
                }
            });
            assert_eq!(certain_mask(s, [usize::MAX; 3]), 7);
            for p in 0..purples {
                for y in 0..yellows {
                    let mut first = [1 + need[at(blue, p, y)], usize::MAX, usize::MAX];
                    if p > 0 {
                        first[1] = need[at(purple, p - 1, y)];
                    }
                    if y > 0 {
                        first[2] = need[at(yellow, p, y - 1)];
                    }
                    let minimum = *first.iter().min().unwrap();
                    need[at(s, p, y)] = minimum;
                    let check = |b| {
                        let u = [b, p, y];
                        let mask = u8::from(b >= first[0])
                            | (u8::from(b >= first[1]) << 1)
                            | (u8::from(b >= first[2]) << 2);
                        assert_eq!(certain(s, u), b >= minimum, "s={s}, u={u:?}");
                        assert_eq!(certain_mask(s, u), mask, "s={s}, u={u:?}");
                    };
                    for (k, &b) in first.iter().enumerate() {
                        if b != usize::MAX && !first[..k].contains(&b) {
                            check(b);
                            if b > 0 {
                                check(b - 1);
                            }
                        }
                    }
                }
            }
        }
    }
}
