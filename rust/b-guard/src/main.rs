use b_guard::MAX_INPUT_BYTES;
use std::io::{self, BufRead, Read, Write};

fn main() -> io::Result<()> {
    run(io::stdin().lock(), io::stdout().lock())
}

fn run(mut input: impl BufRead, mut out: impl Write) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let count = input
            .by_ref()
            .take(MAX_INPUT_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if count == 0 {
            return Ok(());
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        }
        if line.len() > MAX_INPUT_BYTES {
            input.skip_until(b'\n')?;
            writeln!(out, "{{\"error\":\"input_too_large\"}}")?;
        } else {
            out.write_all(&b_guard::solve_json(&line))?;
            out.write_all(b"\n")?;
        }
    }
}

#[test]
fn oversized_line_does_not_consume_the_next_request() {
    let mut data = vec![b'0'; MAX_INPUT_BYTES + 2];
    data.extend_from_slice(b"\n{}");
    let mut out = Vec::new();
    run(data.as_slice(), &mut out).unwrap();
    assert_eq!(
        out,
        b"{\"error\":\"input_too_large\"}\n{\"error\":\"invalid_hybrid_request\"}\n"
    );
}
