//! The parse stage: a strict JSON reader with the same rules in Rust and
//! TypeScript (`../ts/decode.mjs`).
//!
//! Default parsers disagree on inputs a signature or policy check could be
//! confused by, so both sides refuse them here, before the schema stage:
//! - more than [`MAX_MESSAGE_BYTES`](crate::MAX_MESSAGE_BYTES) bytes
//!   (`parse.too_large`);
//! - invalid UTF-8, a byte order mark, a lone surrogate escape, an unescaped
//!   control character or trailing data (`parse.malformed`);
//! - a repeated key in one object (`parse.duplicate_key`);
//! - a fraction, an exponent, `-0` or an integer above 2^53 - 1
//!   (`parse.bad_number`);
//! - nesting deeper than [`MAX_DEPTH`] (`parse.too_deep`).

use serde_json::{Map, Number, Value};

use crate::types::ErrorTag;
use crate::{MAX_INTEGER, MAX_MESSAGE_BYTES};

/// The deepest nesting of objects and arrays a message may have.
pub const MAX_DEPTH: usize = 32;

/// Parses one message under the strict rules above.
pub fn parse(bytes: &[u8]) -> Result<Value, ErrorTag> {
    if bytes.len() > MAX_MESSAGE_BYTES {
        return Err(ErrorTag::ParseTooLarge);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ErrorTag::ParseMalformed)?;
    let mut reader = Reader {
        bytes: text.as_bytes(),
        pos: 0,
    };
    reader.skip_ws();
    let value = reader.value(0)?;
    reader.skip_ws();
    if reader.pos != reader.bytes.len() {
        return Err(ErrorTag::ParseMalformed);
    }
    Ok(value)
}

struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next(&mut self) -> Result<u8, ErrorTag> {
        let b = self.peek().ok_or(ErrorTag::ParseMalformed)?;
        self.pos += 1;
        Ok(b)
    }

    fn expect(&mut self, want: u8) -> Result<(), ErrorTag> {
        if self.next()? == want {
            Ok(())
        } else {
            Err(ErrorTag::ParseMalformed)
        }
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Result<Value, ErrorTag> {
        match self.peek().ok_or(ErrorTag::ParseMalformed)? {
            b'{' => self.object(depth + 1),
            b'[' => self.array(depth + 1),
            b'"' => self.string().map(Value::String),
            b't' => self.literal(b"true", Value::Bool(true)),
            b'f' => self.literal(b"false", Value::Bool(false)),
            b'n' => self.literal(b"null", Value::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => Err(ErrorTag::ParseMalformed),
        }
    }

    fn literal(&mut self, word: &[u8], value: Value) -> Result<Value, ErrorTag> {
        if self.bytes.get(self.pos..self.pos + word.len()) == Some(word) {
            self.pos += word.len();
            Ok(value)
        } else {
            Err(ErrorTag::ParseMalformed)
        }
    }

    fn object(&mut self, depth: usize) -> Result<Value, ErrorTag> {
        if depth > MAX_DEPTH {
            return Err(ErrorTag::ParseTooDeep);
        }
        self.expect(b'{')?;
        let mut map = Map::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Value::Object(map));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(ErrorTag::ParseMalformed);
            }
            let key = self.string()?;
            self.skip_ws();
            self.expect(b':')?;
            self.skip_ws();
            let value = self.value(depth)?;
            if map.insert(key, value).is_some() {
                return Err(ErrorTag::ParseDuplicateKey);
            }
            self.skip_ws();
            match self.next()? {
                b',' => continue,
                b'}' => return Ok(Value::Object(map)),
                _ => return Err(ErrorTag::ParseMalformed),
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Value, ErrorTag> {
        if depth > MAX_DEPTH {
            return Err(ErrorTag::ParseTooDeep);
        }
        self.expect(b'[')?;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Value::Array(items));
        }
        loop {
            self.skip_ws();
            items.push(self.value(depth)?);
            self.skip_ws();
            match self.next()? {
                b',' => continue,
                b']' => return Ok(Value::Array(items)),
                _ => return Err(ErrorTag::ParseMalformed),
            }
        }
    }

    fn number(&mut self) -> Result<Value, ErrorTag> {
        let negative = self.peek() == Some(b'-');
        if negative {
            self.pos += 1;
        }
        let start = self.pos;
        match self.next()? {
            b'0' => {
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(ErrorTag::ParseMalformed);
                }
            }
            b'1'..=b'9' => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(ErrorTag::ParseMalformed),
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err(ErrorTag::ParseBadNumber);
        }
        let digits = &self.bytes[start..self.pos];
        // At most 16 digits can be <= 2^53 - 1; longer is out of range.
        if digits.len() > 16 {
            return Err(ErrorTag::ParseBadNumber);
        }
        let magnitude = digits
            .iter()
            .fold(0u64, |acc, d| acc * 10 + u64::from(d - b'0'));
        if magnitude > MAX_INTEGER {
            return Err(ErrorTag::ParseBadNumber);
        }
        if negative {
            if magnitude == 0 {
                return Err(ErrorTag::ParseBadNumber);
            }
            let signed = i64::try_from(magnitude).map_err(|_| ErrorTag::ParseBadNumber)?;
            Ok(Value::Number(Number::from(-signed)))
        } else {
            Ok(Value::Number(Number::from(magnitude)))
        }
    }

    fn string(&mut self) -> Result<String, ErrorTag> {
        self.expect(b'"')?;
        let mut out = String::new();
        loop {
            let start = self.pos;
            while let Some(b) = self.peek() {
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            // The input is valid UTF-8 and the stops are ASCII, so this slice
            // is on character boundaries.
            let run = std::str::from_utf8(&self.bytes[start..self.pos])
                .map_err(|_| ErrorTag::ParseMalformed)?;
            out.push_str(run);
            match self.next()? {
                b'"' => return Ok(out),
                b'\\' => out.push(self.escape()?),
                _ => return Err(ErrorTag::ParseMalformed),
            }
        }
    }

    fn escape(&mut self) -> Result<char, ErrorTag> {
        Ok(match self.next()? {
            b'"' => '"',
            b'\\' => '\\',
            b'/' => '/',
            b'b' => '\u{8}',
            b'f' => '\u{c}',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            b'u' => {
                let first = self.hex4()?;
                let code = match first {
                    0xD800..=0xDBFF => {
                        self.expect(b'\\')?;
                        self.expect(b'u')?;
                        let second = self.hex4()?;
                        if !(0xDC00..=0xDFFF).contains(&second) {
                            return Err(ErrorTag::ParseMalformed);
                        }
                        0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)
                    }
                    0xDC00..=0xDFFF => return Err(ErrorTag::ParseMalformed),
                    _ => first,
                };
                char::from_u32(code).ok_or(ErrorTag::ParseMalformed)?
            }
            _ => return Err(ErrorTag::ParseMalformed),
        })
    }

    fn hex4(&mut self) -> Result<u32, ErrorTag> {
        let mut code = 0u32;
        for _ in 0..4 {
            let digit = char::from(self.next()?)
                .to_digit(16)
                .ok_or(ErrorTag::ParseMalformed)?;
            code = code * 16 + digit;
        }
        Ok(code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tag(input: &str) -> Option<ErrorTag> {
        parse(input.as_bytes()).err()
    }

    #[test]
    fn refuses_what_default_parsers_disagree_on() {
        assert_eq!(tag(r#"{"a":1,"a":2}"#), Some(ErrorTag::ParseDuplicateKey));
        assert_eq!(tag("1.0"), Some(ErrorTag::ParseBadNumber));
        assert_eq!(tag("1e2"), Some(ErrorTag::ParseBadNumber));
        assert_eq!(tag("-0"), Some(ErrorTag::ParseBadNumber));
        assert_eq!(tag("9007199254740992"), Some(ErrorTag::ParseBadNumber));
        assert_eq!(tag("01"), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag(r#""\ud800""#), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag(r#""\udc00""#), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag("\u{feff}{}"), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag("{} x"), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag("\"a\u{1}\""), Some(ErrorTag::ParseMalformed));
        assert_eq!(tag(&"[".repeat(33)), Some(ErrorTag::ParseTooDeep));
        assert_eq!(
            parse(&[b'"', 0xff, b'"']).err(),
            Some(ErrorTag::ParseMalformed)
        );
    }

    #[test]
    fn reads_what_the_profile_allows() {
        assert_eq!(
            parse(b"9007199254740991").ok(),
            Some(Value::from(MAX_INTEGER))
        );
        assert_eq!(parse(b"-3").ok(), Some(Value::from(-3)));
        assert_eq!(
            parse(r#" {"k":["\ud83d\ude00", true, null, "\u00e9\n"]} "#.as_bytes()).ok(),
            Some(serde_json::json!({"k": ["😀", true, null, "é\n"]}))
        );
        assert!(
            parse(
                &"[".repeat(32)
                    .bytes()
                    .chain("]".repeat(32).bytes())
                    .collect::<Vec<_>>()
            )
            .is_ok()
        );
    }
}
