//! Clean-room TOML 1.1.0 syntax/semantic validator and root-string span extractor.
//!
//! Replaces `toml_edit` for `toml_surgeon` config validation and root `model_catalog_json`
//! lookup without pulling external parser crates into `epx-child`.

use std::collections::HashMap;
use std::ops::Range;

// WHY: Bound untrusted config.toml input size before scanning or building the table tree.
const MAX_TOML_BYTES: usize = 4 * 1024 * 1024;
// WHY: Cap recursive nesting of arrays and inline tables against stack-exhaustion inputs.
const MAX_NESTING_DEPTH: usize = 64;
// WHY: Cap total keys, table headers, and array elements against expansion DoS.
const MAX_ITEMS: usize = 65_536;

const INVALID_TOML_ERR: &str = "config.toml contains invalid TOML";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RootItem {
    String { value: String, span: Range<usize> },
    NonString,
}

impl RootItem {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Self::String { value, .. } => Some(value.as_str()),
            Self::NonString => None,
        }
    }

    pub(crate) fn span(&self) -> Option<Range<usize>> {
        match self {
            Self::String { span, .. } => Some(span.clone()),
            Self::NonString => None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct ParsedDocument {
    root: HashMap<String, RootItem>,
}

impl ParsedDocument {
    pub(crate) fn get(&self, key: &str) -> Option<&RootItem> {
        self.root.get(key)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TableState {
    Implicit,
    Explicit,
    Dotted { owner_section: usize },
    Sealed,
}

#[derive(Debug)]
struct TableNode {
    state: TableState,
    entries: HashMap<String, Entry>,
}

impl TableNode {
    fn new(state: TableState) -> Self {
        Self {
            state,
            entries: HashMap::new(),
        }
    }
}

#[derive(Debug)]
enum Entry {
    Table(TableNode),
    ArrayOfTables(Vec<TableNode>),
    Value(ParsedValue),
}

#[derive(Debug)]
enum ParsedValue {
    String { value: String, span: Range<usize> },
    Other,
}

pub(crate) fn parse_document(content: &str) -> Result<ParsedDocument, String> {
    if content.len() > MAX_TOML_BYTES {
        return Err(INVALID_TOML_ERR.to_owned());
    }
    let mut parser = Parser::new(content);
    parser
        .parse_root()
        .map_err(|()| INVALID_TOML_ERR.to_owned())
}

struct Parser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    items_seen: usize,
    depth: usize,
    section_seq: usize,
    section_id: usize,
    root: TableNode,
    /// Navigation key path from `root` to the active table section.
    current_path: Vec<String>,
}

impl<'a> Parser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            items_seen: 0,
            depth: 0,
            section_seq: 0,
            section_id: 0,
            root: TableNode::new(TableState::Explicit),
            current_path: Vec::new(),
        }
    }

    fn next_section_id(&mut self) -> usize {
        self.section_seq += 1;
        self.section_seq
    }

    fn count_item(&mut self) -> Result<(), ()> {
        self.items_seen = self.items_seen.checked_add(1).ok_or(())?;
        if self.items_seen > MAX_ITEMS {
            return Err(());
        }
        Ok(())
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn peek_at(&self, offset: usize) -> Option<u8> {
        self.bytes.get(self.pos + offset).copied()
    }

    fn starts_with(&self, needle: &[u8]) -> bool {
        self.bytes[self.pos..].starts_with(needle)
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t')) {
            self.pos += 1;
        }
    }

    fn consume_newline(&mut self) -> Result<bool, ()> {
        match self.peek() {
            Some(b'\n') => {
                self.pos += 1;
                Ok(true)
            }
            Some(b'\r') => {
                if self.peek_at(1) == Some(b'\n') {
                    self.pos += 2;
                    Ok(true)
                } else {
                    Err(())
                }
            }
            _ => Ok(false),
        }
    }

    fn skip_comment(&mut self) -> Result<(), ()> {
        if self.peek() != Some(b'#') {
            return Ok(());
        }
        self.pos += 1;
        while let Some(b) = self.peek() {
            match b {
                b'\n' => break,
                b'\r' => {
                    if self.peek_at(1) == Some(b'\n') {
                        break;
                    }
                    return Err(());
                }
                0x00..=0x08 | 0x0B..=0x1F | 0x7F => return Err(()),
                _ => self.pos += 1,
            }
        }
        Ok(())
    }

    fn expect_line_end(&mut self) -> Result<(), ()> {
        self.skip_ws();
        self.skip_comment()?;
        match self.peek() {
            None => Ok(()),
            Some(b'\n' | b'\r') => {
                self.consume_newline()?;
                Ok(())
            }
            Some(_) => Err(()),
        }
    }

    fn skip_ws_and_newlines(&mut self) -> Result<(), ()> {
        loop {
            self.skip_ws();
            if self.peek() == Some(b'#') {
                self.skip_comment()?;
            }
            if !self.consume_newline()? {
                break;
            }
        }
        Ok(())
    }

    fn parse_root(&mut self) -> Result<ParsedDocument, ()> {
        loop {
            self.skip_ws();
            match self.peek() {
                None => break,
                Some(b'#') => {
                    self.skip_comment()?;
                    if self.peek().is_some() {
                        self.consume_newline()?;
                    }
                }
                Some(b'\n' | b'\r') => {
                    self.consume_newline()?;
                }
                Some(b'[') => {
                    self.parse_table_header()?;
                    self.expect_line_end()?;
                }
                Some(_) => {
                    self.parse_keyval_in_current_table()?;
                    self.expect_line_end()?;
                }
            }
        }

        let mut root_map = HashMap::with_capacity(self.root.entries.len());
        for (k, entry) in self.root.entries.drain() {
            let item = match entry {
                Entry::Value(ParsedValue::String { value, span }) => {
                    RootItem::String { value, span }
                }
                Entry::Value(ParsedValue::Other) | Entry::Table(_) | Entry::ArrayOfTables(_) => {
                    RootItem::NonString
                }
            };
            root_map.insert(k, item);
        }
        Ok(ParsedDocument { root: root_map })
    }

    fn parse_table_header(&mut self) -> Result<(), ()> {
        self.count_item()?;
        let is_array_table = self.starts_with(b"[[");
        self.pos += if is_array_table { 2 } else { 1 };
        self.skip_ws();
        let keys = self.parse_dotted_key(0)?;
        self.skip_ws();
        if is_array_table {
            if !self.starts_with(b"]]") {
                return Err(());
            }
            self.pos += 2;
        } else {
            if self.peek() != Some(b']') {
                return Err(());
            }
            self.pos += 1;
        }

        self.section_id = self.next_section_id();
        let mut node = &mut self.root;
        let (parents, last) = keys.split_at(keys.len() - 1);
        for key in parents {
            let entry = node
                .entries
                .entry(key.clone())
                .or_insert_with(|| Entry::Table(TableNode::new(TableState::Implicit)));
            match entry {
                Entry::Table(sub) => {
                    if sub.state == TableState::Sealed {
                        return Err(());
                    }
                    node = sub;
                }
                Entry::ArrayOfTables(arr) => {
                    node = arr.last_mut().ok_or(())?;
                }
                Entry::Value(_) => return Err(()),
            }
        }

        let final_key = &last[0];
        if is_array_table {
            match node.entries.get_mut(final_key) {
                None => {
                    node.entries.insert(
                        final_key.clone(),
                        Entry::ArrayOfTables(vec![TableNode::new(TableState::Explicit)]),
                    );
                }
                Some(Entry::ArrayOfTables(arr)) => {
                    arr.push(TableNode::new(TableState::Explicit));
                }
                Some(Entry::Table(_) | Entry::Value(_)) => return Err(()),
            }
        } else {
            match node.entries.get_mut(final_key) {
                None => {
                    node.entries.insert(
                        final_key.clone(),
                        Entry::Table(TableNode::new(TableState::Explicit)),
                    );
                }
                Some(Entry::Table(existing)) => match existing.state {
                    TableState::Implicit => {
                        existing.state = TableState::Explicit;
                    }
                    TableState::Explicit | TableState::Dotted { .. } | TableState::Sealed => {
                        return Err(());
                    }
                },
                Some(Entry::ArrayOfTables(_) | Entry::Value(_)) => return Err(()),
            }
        }
        self.current_path = keys;
        Ok(())
    }

    fn current_table_mut(&mut self) -> Result<&mut TableNode, ()> {
        let mut node = &mut self.root;
        for key in &self.current_path {
            match node.entries.get_mut(key) {
                Some(Entry::Table(sub)) => node = sub,
                Some(Entry::ArrayOfTables(arr)) => {
                    node = arr.last_mut().ok_or(())?;
                }
                Some(Entry::Value(_)) | None => return Err(()),
            }
        }
        Ok(node)
    }

    fn parse_keyval_in_current_table(&mut self) -> Result<(), ()> {
        self.count_item()?;
        let base_depth = self.current_path.len();
        let keys = self.parse_dotted_key(base_depth)?;
        self.skip_ws();
        if self.peek() != Some(b'=') {
            return Err(());
        }
        self.pos += 1;
        self.skip_ws();
        let added_depth = base_depth + (keys.len() - 1);
        let saved_depth = self.depth;
        self.depth = self.depth.checked_add(added_depth).ok_or(())?;
        let val_res = if self.depth > MAX_NESTING_DEPTH {
            Err(())
        } else {
            self.parse_value()
        };
        self.depth = saved_depth;
        let val_entry = val_res?;
        let owner_section = self.section_id;
        let table = self.current_table_mut()?;
        insert_dotted_entry(table, &keys, val_entry, owner_section)
    }

    fn parse_dotted_key(&mut self, base_depth: usize) -> Result<Vec<String>, ()> {
        if base_depth > MAX_NESTING_DEPTH {
            return Err(());
        }
        let mut parts = vec![self.parse_simple_key()?];
        loop {
            self.skip_ws();
            if self.peek() != Some(b'.') {
                break;
            }
            self.pos += 1;
            self.skip_ws();
            self.count_item()?;
            parts.push(self.parse_simple_key()?);
            let Some(total_depth) = base_depth.checked_add(parts.len() - 1) else {
                return Err(());
            };
            if parts.len() > MAX_NESTING_DEPTH || total_depth > MAX_NESTING_DEPTH {
                return Err(());
            }
        }
        Ok(parts)
    }

    fn parse_simple_key(&mut self) -> Result<String, ()> {
        match self.peek() {
            Some(b'"') => {
                if self.starts_with(b"\"\"\"") {
                    return Err(());
                }
                self.parse_basic_string().map(|(s, _)| s)
            }
            Some(b'\'') => {
                if self.starts_with(b"'''") {
                    return Err(());
                }
                self.parse_literal_string().map(|(s, _)| s)
            }
            Some(b) if is_bare_key_byte(b) => {
                let start = self.pos;
                while self.peek().is_some_and(is_bare_key_byte) {
                    self.pos += 1;
                }
                Ok(self.src[start..self.pos].to_owned())
            }
            _ => Err(()),
        }
    }

    fn parse_value(&mut self) -> Result<Entry, ()> {
        match self.peek() {
            Some(b'"') => {
                let (value, span) = if self.starts_with(b"\"\"\"") {
                    self.parse_multiline_basic_string()?
                } else {
                    self.parse_basic_string()?
                };
                Ok(Entry::Value(ParsedValue::String { value, span }))
            }
            Some(b'\'') => {
                let (value, span) = if self.starts_with(b"'''") {
                    self.parse_multiline_literal_string()?
                } else {
                    self.parse_literal_string()?
                };
                Ok(Entry::Value(ParsedValue::String { value, span }))
            }
            Some(b'[') => {
                self.parse_array()?;
                Ok(Entry::Value(ParsedValue::Other))
            }
            Some(b'{') => {
                let table = self.parse_inline_table()?;
                Ok(Entry::Table(table))
            }
            Some(_) => {
                self.parse_scalar_non_string()?;
                Ok(Entry::Value(ParsedValue::Other))
            }
            None => Err(()),
        }
    }

    fn parse_basic_string(&mut self) -> Result<(String, Range<usize>), ()> {
        let start = self.pos;
        if self.peek() != Some(b'"') {
            return Err(());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            match b {
                b'"' => {
                    self.pos += 1;
                    return Ok((out, start..self.pos));
                }
                b'\\' => {
                    self.pos += 1;
                    let ch = self.parse_escape_char()?;
                    out.push(ch);
                }
                0x00..=0x08 | 0x0A..=0x1F | 0x7F => return Err(()),
                _ => {
                    let ch = self.next_char()?;
                    out.push(ch);
                }
            }
        }
        Err(())
    }

    fn parse_multiline_basic_string(&mut self) -> Result<(String, Range<usize>), ()> {
        let start = self.pos;
        if !self.starts_with(b"\"\"\"") {
            return Err(());
        }
        self.pos += 3;
        // TOML spec: trim newline immediately following opening delimiter.
        let _ = self.consume_newline()?;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            match b {
                b'"' => {
                    let mut run = 0usize;
                    while self.peek_at(run) == Some(b'"') {
                        run += 1;
                    }
                    if run < 3 {
                        for _ in 0..run {
                            out.push('"');
                        }
                        self.pos += run;
                    } else if run <= 5 {
                        for _ in 0..(run - 3) {
                            out.push('"');
                        }
                        self.pos += run;
                        return Ok((out, start..self.pos));
                    } else {
                        return Err(());
                    }
                }
                b'\\' => {
                    self.pos += 1;
                    if self.skip_line_ending_backslash()? {
                        continue;
                    }
                    let ch = self.parse_escape_char()?;
                    out.push(ch);
                }
                b'\r' => {
                    if self.peek_at(1) == Some(b'\n') {
                        self.pos += 2;
                        out.push_str("\r\n");
                    } else {
                        return Err(());
                    }
                }
                b'\n' => {
                    self.pos += 1;
                    out.push('\n');
                }
                0x00..=0x08 | 0x0B..=0x0C | 0x0E..=0x1F | 0x7F => return Err(()),
                _ => {
                    let ch = self.next_char()?;
                    out.push(ch);
                }
            }
        }
        Err(())
    }

    fn skip_line_ending_backslash(&mut self) -> Result<bool, ()> {
        let saved = self.pos;
        while matches!(self.peek(), Some(b' ' | b'\t')) {
            self.pos += 1;
        }
        if !self.consume_newline()? {
            self.pos = saved;
            return Ok(false);
        }
        loop {
            while matches!(self.peek(), Some(b' ' | b'\t')) {
                self.pos += 1;
            }
            if !self.consume_newline()? {
                break;
            }
        }
        Ok(true)
    }

    fn parse_escape_char(&mut self) -> Result<char, ()> {
        let esc = self.peek().ok_or(())?;
        self.pos += 1;
        match esc {
            b'b' => Ok('\u{0008}'),
            b't' => Ok('\t'),
            b'n' => Ok('\n'),
            b'f' => Ok('\u{000C}'),
            b'r' => Ok('\r'),
            b'e' => Ok('\u{001B}'), // TOML 1.1.0 escape
            b'"' => Ok('"'),
            b'\\' => Ok('\\'),
            b'x' => self.parse_hex_scalar(2), // TOML 1.1.0 \xHH
            b'u' => self.parse_hex_scalar(4),
            b'U' => self.parse_hex_scalar(8),
            _ => Err(()),
        }
    }

    fn parse_hex_scalar(&mut self, digits: usize) -> Result<char, ()> {
        let slice = self.bytes.get(self.pos..self.pos + digits).ok_or(())?;
        if !slice.iter().all(u8::is_ascii_hexdigit) {
            return Err(());
        }
        let hex_str = std::str::from_utf8(slice).map_err(|_| ())?;
        let cp = u32::from_str_radix(hex_str, 16).map_err(|_| ())?;
        self.pos += digits;
        char::from_u32(cp).ok_or(())
    }

    fn parse_literal_string(&mut self) -> Result<(String, Range<usize>), ()> {
        let start = self.pos;
        if self.peek() != Some(b'\'') {
            return Err(());
        }
        self.pos += 1;
        let content_start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            match b {
                b'\'' => {
                    let value = self.src[content_start..self.pos].to_owned();
                    self.pos += 1;
                    return Ok((value, start..self.pos));
                }
                0x00..=0x08 | 0x0A..=0x1F | 0x7F => return Err(()),
                _ => {
                    let _ = self.next_char()?;
                }
            }
        }
        Err(())
    }

    fn parse_multiline_literal_string(&mut self) -> Result<(String, Range<usize>), ()> {
        let start = self.pos;
        if !self.starts_with(b"'''") {
            return Err(());
        }
        self.pos += 3;
        let _ = self.consume_newline()?;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            match b {
                b'\'' => {
                    let mut run = 0usize;
                    while self.peek_at(run) == Some(b'\'') {
                        run += 1;
                    }
                    if run < 3 {
                        for _ in 0..run {
                            out.push('\'');
                        }
                        self.pos += run;
                    } else if run <= 5 {
                        for _ in 0..(run - 3) {
                            out.push('\'');
                        }
                        self.pos += run;
                        return Ok((out, start..self.pos));
                    } else {
                        return Err(());
                    }
                }
                b'\r' => {
                    if self.peek_at(1) == Some(b'\n') {
                        self.pos += 2;
                        out.push_str("\r\n");
                    } else {
                        return Err(());
                    }
                }
                b'\n' => {
                    self.pos += 1;
                    out.push('\n');
                }
                0x00..=0x08 | 0x0B..=0x0C | 0x0E..=0x1F | 0x7F => return Err(()),
                _ => {
                    let ch = self.next_char()?;
                    out.push(ch);
                }
            }
        }
        Err(())
    }

    fn next_char(&mut self) -> Result<char, ()> {
        let ch = self.src[self.pos..].chars().next().ok_or(())?;
        self.pos += ch.len_utf8();
        Ok(ch)
    }

    fn enter_nested(&mut self) -> Result<(), ()> {
        self.depth += 1;
        if self.depth > MAX_NESTING_DEPTH {
            return Err(());
        }
        Ok(())
    }

    fn exit_nested(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    fn parse_array(&mut self) -> Result<(), ()> {
        self.enter_nested()?;
        self.pos += 1; // '['
        let res = (|| {
            loop {
                self.skip_ws_and_newlines()?;
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Ok(());
                }
                self.count_item()?;
                let _ = self.parse_value()?;
                self.skip_ws_and_newlines()?;
                match self.peek() {
                    Some(b',') => {
                        self.pos += 1;
                    }
                    Some(b']') => {
                        self.pos += 1;
                        return Ok(());
                    }
                    _ => return Err(()),
                }
            }
        })();
        self.exit_nested();
        res
    }

    fn parse_inline_table(&mut self) -> Result<TableNode, ()> {
        self.enter_nested()?;
        self.pos += 1; // '{'
        let mut table = TableNode::new(TableState::Explicit);
        let inline_section = self.next_section_id();
        let res = (|| {
            loop {
                // TOML 1.1.0 permits newlines, comments, and trailing commas in inline tables.
                self.skip_ws_and_newlines()?;
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    break;
                }
                self.count_item()?;
                let keys = self.parse_dotted_key(self.depth)?;
                self.skip_ws();
                if self.peek() != Some(b'=') {
                    return Err(());
                }
                self.pos += 1;
                self.skip_ws();
                let added_depth = keys.len() - 1;
                let saved_depth = self.depth;
                self.depth = self.depth.checked_add(added_depth).ok_or(())?;
                let entry_res = if self.depth > MAX_NESTING_DEPTH {
                    Err(())
                } else {
                    self.parse_value()
                };
                self.depth = saved_depth;
                let entry = entry_res?;
                insert_dotted_entry(&mut table, &keys, entry, inline_section)?;
                self.skip_ws_and_newlines()?;
                match self.peek() {
                    Some(b',') => {
                        self.pos += 1;
                    }
                    Some(b'}') => {
                        self.pos += 1;
                        break;
                    }
                    _ => return Err(()),
                }
            }
            seal_inline_table(&mut table);
            Ok(table)
        })();
        self.exit_nested();
        res
    }

    fn parse_scalar_non_string(&mut self) -> Result<(), ()> {
        let start = self.pos;
        // Scan token up to TOML value terminator. Note that RFC 3339 date-time allows a single
        // space between date and time (`YYYY-MM-DD HH:MM:SS`), handled explicitly below.
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'#' | b',' | b']' | b'}') {
                break;
            }
            self.pos += 1;
        }
        let first = &self.src[start..self.pos];
        if first.is_empty() {
            return Err(());
        }
        // Handle space-separated RFC 3339 datetime: `YYYY-MM-DD HH:MM...`
        if is_local_date(first) && self.peek() == Some(b' ') {
            let after_space = self.pos + 1;
            if self.bytes.get(after_space).is_some_and(u8::is_ascii_digit)
                && self
                    .bytes
                    .get(after_space + 1)
                    .is_some_and(u8::is_ascii_digit)
                && self.bytes.get(after_space + 2) == Some(&b':')
            {
                self.pos = after_space;
                while let Some(b) = self.peek() {
                    if matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'#' | b',' | b']' | b'}') {
                        break;
                    }
                    self.pos += 1;
                }
                let combined = &self.src[start..self.pos];
                return if is_valid_datetime(combined) {
                    Ok(())
                } else {
                    Err(())
                };
            }
        }
        if is_valid_scalar(first) {
            Ok(())
        } else {
            Err(())
        }
    }
}

fn insert_dotted_entry(
    mut table: &mut TableNode,
    keys: &[String],
    val_entry: Entry,
    owner_section: usize,
) -> Result<(), ()> {
    let (parents, last) = keys.split_at(keys.len() - 1);
    for key in parents {
        let next = table
            .entries
            .entry(key.clone())
            .or_insert_with(|| Entry::Table(TableNode::new(TableState::Dotted { owner_section })));
        match next {
            Entry::Table(sub) => match sub.state {
                TableState::Implicit => {
                    sub.state = TableState::Dotted { owner_section };
                    table = sub;
                }
                TableState::Dotted { owner_section: s } if s == owner_section => {
                    table = sub;
                }
                TableState::Explicit | TableState::Dotted { .. } | TableState::Sealed => {
                    return Err(());
                }
            },
            Entry::ArrayOfTables(_) | Entry::Value(_) => return Err(()),
        }
    }
    let final_key = &last[0];
    if table.entries.contains_key(final_key) {
        return Err(());
    }
    table.entries.insert(final_key.clone(), val_entry);
    Ok(())
}

fn seal_inline_table(table: &mut TableNode) {
    table.state = TableState::Sealed;
    for entry in table.entries.values_mut() {
        match entry {
            Entry::Table(sub) => seal_inline_table(sub),
            Entry::ArrayOfTables(arr) => {
                for elem in arr {
                    seal_inline_table(elem);
                }
            }
            Entry::Value(_) => {}
        }
    }
}

fn is_bare_key_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_valid_scalar(tok: &str) -> bool {
    if matches!(tok, "true" | "false") {
        return true;
    }
    if matches!(tok, "inf" | "+inf" | "-inf" | "nan" | "+nan" | "-nan") {
        return true;
    }
    if is_valid_datetime(tok) || is_local_date(tok) || is_local_time(tok) {
        return true;
    }
    if is_valid_integer(tok) {
        return true;
    }
    is_valid_float(tok)
}

fn is_valid_integer(tok: &str) -> bool {
    if let Some(hex) = tok.strip_prefix("0x") {
        return parse_prefixed_int(hex, 16);
    }
    if let Some(oct) = tok.strip_prefix("0o") {
        return parse_prefixed_int(oct, 8);
    }
    if let Some(bin) = tok.strip_prefix("0b") {
        return parse_prefixed_int(bin, 2);
    }
    let (neg, body) = match tok.as_bytes().first() {
        Some(b'+') => (false, &tok[1..]),
        Some(b'-') => (true, &tok[1..]),
        _ => (false, tok),
    };
    if !is_valid_dec_int_part(body) {
        return false;
    }
    let cleaned: String = body.chars().filter(|&c| c != '_').collect();
    if neg {
        format!("-{cleaned}").parse::<i64>().is_ok()
    } else {
        cleaned.parse::<i64>().is_ok()
    }
}

fn parse_prefixed_int(body: &str, radix: u32) -> bool {
    if body.is_empty() || body.starts_with('_') || body.ends_with('_') {
        return false;
    }
    let mut prev_underscore = false;
    let mut cleaned = String::with_capacity(body.len());
    for b in body.bytes() {
        if b == b'_' {
            if prev_underscore {
                return false;
            }
            prev_underscore = true;
            continue;
        }
        prev_underscore = false;
        let ok = match radix {
            16 => b.is_ascii_hexdigit(),
            8 => matches!(b, b'0'..=b'7'),
            2 => matches!(b, b'0' | b'1'),
            _ => false,
        };
        if !ok {
            return false;
        }
        cleaned.push(b as char);
    }
    i64::from_str_radix(&cleaned, radix).is_ok()
}

fn is_valid_dec_int_part(body: &str) -> bool {
    let bytes = body.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if bytes.len() == 1 {
        return bytes[0].is_ascii_digit();
    }
    // No leading zeros in multi-digit decimal integers.
    if bytes[0] == b'0' {
        return false;
    }
    is_valid_digit_run(bytes)
}

fn is_valid_digit_run(bytes: &[u8]) -> bool {
    if bytes.is_empty() || !bytes[0].is_ascii_digit() || !bytes[bytes.len() - 1].is_ascii_digit() {
        return false;
    }
    let mut prev_underscore = false;
    for &b in bytes {
        if b == b'_' {
            if prev_underscore {
                return false;
            }
            prev_underscore = true;
        } else if b.is_ascii_digit() {
            prev_underscore = false;
        } else {
            return false;
        }
    }
    true
}

fn is_valid_float(tok: &str) -> bool {
    let body = match tok.as_bytes().first() {
        Some(b'+' | b'-') => &tok[1..],
        _ => tok,
    };
    let (mantissa, exp) = match body.find(['e', 'E']) {
        Some(idx) => (&body[..idx], Some(&body[idx + 1..])),
        None => (body, None),
    };
    let (int_part, frac_part) = match mantissa.find('.') {
        Some(idx) => (&mantissa[..idx], Some(&mantissa[idx + 1..])),
        None => (mantissa, None),
    };
    if frac_part.is_none() && exp.is_none() {
        return false;
    }
    if !is_valid_dec_int_part(int_part) {
        return false;
    }
    if let Some(frac) = frac_part
        && !is_valid_digit_run(frac.as_bytes())
    {
        return false;
    }
    if let Some(exp_str) = exp {
        let exp_body = match exp_str.as_bytes().first() {
            Some(b'+' | b'-') => &exp_str[1..],
            _ => exp_str,
        };
        if !is_valid_digit_run(exp_body.as_bytes()) {
            return false;
        }
    }
    let cleaned: String = tok.chars().filter(|&c| c != '_').collect();
    cleaned.parse::<f64>().is_ok_and(f64::is_finite)
}

fn parse_fixed_u32(bytes: &[u8]) -> Option<u32> {
    if !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

fn is_leap_year(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

fn is_local_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let (Some(year), Some(month), Some(day)) = (
        parse_fixed_u32(&b[0..4]),
        parse_fixed_u32(&b[5..7]),
        parse_fixed_u32(&b[8..10]),
    ) else {
        return false;
    };
    if !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => return false,
    };
    day <= max_day
}

fn is_local_time(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 5 || b[2] != b':' {
        return false;
    }
    let (Some(hour), Some(min)) = (parse_fixed_u32(&b[0..2]), parse_fixed_u32(&b[3..5])) else {
        return false;
    };
    if hour > 23 || min > 59 {
        return false;
    }
    if b.len() == 5 {
        // TOML 1.1.0 permits omitting `:SS`.
        return true;
    }
    if b.len() < 8 || b[5] != b':' {
        return false;
    }
    let Some(sec) = parse_fixed_u32(&b[6..8]) else {
        return false;
    };
    if sec > 60 {
        return false;
    }
    if b.len() == 8 {
        return true;
    }
    if b[8] != b'.' || b.len() == 9 {
        return false;
    }
    b[9..].iter().all(u8::is_ascii_digit)
}

fn is_valid_datetime(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 16 || !matches!(b[10], b'T' | b't' | b' ') {
        return false;
    }
    if !is_local_date(&s[..10]) {
        return false;
    }
    let rest = &s[11..];
    if let Some(without_z) = rest.strip_suffix(['Z', 'z']) {
        return is_local_time(without_z);
    }
    if let Some(sign_idx) = rest.rfind(['+', '-']) {
        let time_part = &rest[..sign_idx];
        let off = &rest[sign_idx + 1..];
        let ob = off.as_bytes();
        if ob.len() != 5 || ob[2] != b':' {
            return false;
        }
        let (Some(oh), Some(om)) = (parse_fixed_u32(&ob[0..2]), parse_fixed_u32(&ob[3..5])) else {
            return false;
        };
        return oh <= 23 && om <= 59 && is_local_time(time_part);
    }
    is_local_time(rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_root_string_and_exact_span_for_all_string_forms() {
        let basic = "model = \"gpt-5\"\nmodel_catalog_json = \"easyproxy-catalog.json\" # ok\n";
        let doc = parse_document(basic).unwrap();
        let item = doc.get("model_catalog_json").unwrap();
        assert_eq!(item.as_str(), Some("easyproxy-catalog.json"));
        let span = item.span().unwrap();
        assert_eq!(&basic[span], "\"easyproxy-catalog.json\"");

        let literal = "model_catalog_json = './easyproxy-catalog.json'\n";
        let doc = parse_document(literal).unwrap();
        let item = doc.get("model_catalog_json").unwrap();
        assert_eq!(item.as_str(), Some("./easyproxy-catalog.json"));
        assert_eq!(&literal[item.span().unwrap()], "'./easyproxy-catalog.json'");

        let multiline = "model_catalog_json = \"\"\"\npath/with\\nline.json\"\"\"\n";
        let doc = parse_document(multiline).unwrap();
        let item = doc.get("model_catalog_json").unwrap();
        assert_eq!(item.as_str(), Some("path/with\nline.json"));
        assert_eq!(
            &multiline[item.span().unwrap()],
            "\"\"\"\npath/with\\nline.json\"\"\""
        );
    }

    #[test]
    fn classifies_non_string_and_table_root_entries_as_non_string() {
        for input in [
            "model_catalog_json = 42\n",
            "model_catalog_json.path = 'user.json'\n",
            "[model_catalog_json]\npath = 'user.json'\n",
            "[[model_catalog_json]]\npath = 'user.json'\n",
            "model_catalog_json = { path = 'user.json' }\n",
            "model_catalog_json = ['user.json']\n",
        ] {
            let doc = parse_document(input).unwrap();
            let item = doc.get("model_catalog_json").unwrap();
            assert_eq!(item.as_str(), None, "input={input:?}");
        }
    }

    #[test]
    fn accepts_toml_1_1_features() {
        let input = r#"
# TOML 1.1.0 escapes, optional seconds, multiline inline table with trailing comma
esc = "\e\x41\u0042\U00000043"
t_short = 07:32
dt_short = 2026-12-08T07:32Z
dt_space = 2026-12-08 07:32:15+09:00
inline = {
  a = 1, # comment inside inline table
  b = [1, 2, 3,],
}
hex = 0xDEAD_BEEF
oct = 0o755
bin = 0b1010_0101
flt = +1_000.5e-2
specials = [inf, -inf, +nan]

[a.b]
x = 1

[a]
y = 2

[[items]]
name = "one"

[[items]]
name = "two"
[items.meta]
ok = true
"#;
        let doc = parse_document(input).unwrap();
        assert_eq!(
            doc.get("esc").and_then(RootItem::as_str),
            Some("\u{001B}ABC")
        );

        // Dotted keys around an inline table value in the same section stay valid.
        let sibling_dotted = "a.first = { x = 1 }\na.second = 2\n";
        assert!(parse_document(sibling_dotted).is_ok());
    }

    #[test]
    fn rejects_invalid_toml_syntax_and_semantic_conflicts() {
        for bad in [
            "model_catalog_json = 'unterminated\n",
            "model_catalog_json\n",
            "model_catalog_json = 'a'\nmodel_catalog_json = 'b'\n",
            "a = 1\na.b = 2\n",
            "a.b = 1\n[a]\nc = 2\n",
            "[a]\nx = 1\n[a]\ny = 2\n",
            "a = { b = 1 }\n[a.c]\nd = 2\n",
            "a = []\n[[a]]\n",
            "[a.b]\nx = 1\n[a]\nb.y = 2\n",
            "n = 01\n",
            "n = 1__2\n",
            "d = 2025-02-29\n",
            "t = 24:00:00\n",
            "s = \"raw\nnewline\"\n",
            "s = \"bad\\q\"\n",
            "s = \"surrogate\\uD800\"\n",
            "s = \"bare\rcr\"\n",
            "s = \"\"\"\"\"\"\"\"\"\n",
            "\u{feff}a = 1\n",
        ] {
            assert!(
                parse_document(bad).is_err(),
                "expected invalid TOML to be rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn allows_extending_implicit_super_table_via_dotted_key() {
        for valid in [
            "[a.b.c]\nx = 1\n[a]\nb.d = 2\nb.e = 3\n",
            "[a.b.c]\nx = 1\n[a]\nb.d = 2\n[a.b.f]\ng = 3\n",
            "[a.b.c]\nx = 1\n[other]\nz = 0\n[a]\nb.d = 2\n",
        ] {
            assert!(
                parse_document(valid).is_ok(),
                "expected valid TOML with implicit super-table dotted extension: {valid:?}"
            );
        }

        for invalid in [
            "[a.b.c]\nx = 1\n[a]\nb.d = 2\n[a.b]\ne = 3\n",
            "[a.b.c]\nx = 1\n[a]\nb.c.y = 2\n",
            "[a.b.c]\nx = 1\n[a]\nb = { d = 2 }\n",
            "[a.b]\nx = 1\n[a]\nb.y = 2\n",
            "[[a.b]]\nx = 1\n[a]\nb.y = 2\n",
        ] {
            assert!(
                parse_document(invalid).is_err(),
                "expected invalid TOML super-table conflict to be rejected: {invalid:?}"
            );
        }
    }

    #[test]
    fn differential_toml_1_1_corpus_semantics() {
        for valid in [
            "\"\" = \"empty-key\"\n",
            "a.\"b.c\".'d' = 1\n",
            "x = { a.b = 1, a.c = 2, }\n",
            "ml = \"\"\"hello \\\n   world\"\"\"\n",
            "quotes = \"\"\"\"\"five\"\"\"\"\"\n",
            "dt = 2024-02-29 12:34+09:00\n",
            "[[a]]\nb.c = 1\n[[a]]\nb.c = 2\n",
            "[[a.b]]\nx = 1\n[a]\ny = 2\n",
            "a.b.c = 1\n[a.b.d]\nx = 2\n",
            "i_min = -9223372036854775808\ni_max = 9223372036854775807\n",
            "f_max = 1.7976931348623157e308\nf_under = 1e-9999\nf_zero = 0e9999\n",
            "\"\\x61\" = 1\n",
        ] {
            assert!(
                parse_document(valid).is_ok(),
                "expected valid TOML 1.1.0 corpus entry: {valid:?}"
            );
        }

        for invalid in [
            "x = { a = 1 }\nx.b = 2\n",
            "x = { a.b = 1 }\n[x.a]\nc = 2\n",
            "x = { a.b = 1 }\n[x.a.c]\nd = 2\n",
            "a.b.c = 1\n[a]\nd = 2\n",
            "i = +0x1\n",
            "i = 9223372036854775808\n",
            "f = 1.8e308\n",
            "f = -1.8e308\n",
            "f = 1e9999\n",
            "f = 1.\n",
            "f = .1\n",
            "d = 2100-02-29\n",
            "t = 12:60\n",
            "t = 12:00:61\n",
            "s = \"\\xZZ\"\n",
            "k = [1 2]\n",
            "[a.]\nx = 1\n",
            "[.a]\nx = 1\n",
        ] {
            assert!(
                parse_document(invalid).is_err(),
                "expected invalid TOML 1.1.0 corpus entry to be rejected: {invalid:?}"
            );
        }
    }

    fn repeat_dotted(seg: &str, count: usize) -> String {
        let mut out = String::with_capacity((seg.len() + 1) * count);
        for i in 0..count {
            if i > 0 {
                out.push('.');
            }
            out.push_str(seg);
        }
        out
    }

    #[test]
    fn enforces_bounds_fail_closed() {
        let ok_arrays = format!(
            "a = {}{}\n",
            "[".repeat(MAX_NESTING_DEPTH),
            "]".repeat(MAX_NESTING_DEPTH)
        );
        assert!(parse_document(&ok_arrays).is_ok());

        let deep_open = "[".repeat(MAX_NESTING_DEPTH + 1);
        let deep_close = "]".repeat(MAX_NESTING_DEPTH + 1);
        let deep = format!("a = {deep_open}{deep_close}\n");
        assert!(parse_document(&deep).is_err());

        // Dotted-key nesting limit prevents recursive Drop / seal stack overflow DoS.
        let ok_dotted = format!("{} = 1\n", repeat_dotted("k", MAX_NESTING_DEPTH));
        assert!(parse_document(&ok_dotted).is_ok());

        let deep_dotted_keyval = format!("{} = 1\n", repeat_dotted("k", MAX_NESTING_DEPTH + 1));
        assert!(parse_document(&deep_dotted_keyval).is_err());

        let dos_dotted_keyval = format!("{} = 1\n", repeat_dotted("a", 10_000));
        assert!(parse_document(&dos_dotted_keyval).is_err());

        let dos_dotted_header = format!("[{}]\nx = 1\n", repeat_dotted("a", 10_000));
        assert!(parse_document(&dos_dotted_header).is_err());

        let dos_dotted_inline = format!("x = {{ {} = 1 }}\n", repeat_dotted("a", 10_000));
        assert!(parse_document(&dos_dotted_inline).is_err());

        // Exact MAX_NESTING_DEPTH header permits scalar values but rejects extra nesting.
        let max_header = repeat_dotted("h", MAX_NESTING_DEPTH);
        assert!(parse_document(&format!("[{max_header}]\nk = 1\n")).is_ok());
        assert!(parse_document(&format!("[{max_header}]\nk.x = 1\n")).is_err());
        assert!(parse_document(&format!("[{max_header}]\nk = {{ x = 1 }}\n")).is_err());

        // Combined table header + dotted key + inline table nesting must respect MAX_NESTING_DEPTH.
        let half = MAX_NESTING_DEPTH / 2;
        let header_path = (0..half)
            .map(|i| format!("t{i}"))
            .collect::<Vec<_>>()
            .join(".");
        let key_path = (0..=half)
            .map(|i| format!("k{i}"))
            .collect::<Vec<_>>()
            .join(".");
        let combined_overflow = format!("[{header_path}]\n{key_path} = {{ a.b = 1 }}\n");
        assert!(parse_document(&combined_overflow).is_err());

        // Dotted-key segments must count against MAX_ITEMS.
        let segs_per_line = 32;
        let lines_needed = (MAX_ITEMS / segs_per_line) + 2;
        let mut many_dotted = String::new();
        for i in 0..lines_needed {
            many_dotted.push_str(&format!("k{i}"));
            for j in 1..segs_per_line {
                many_dotted.push_str(&format!(".s{j}"));
            }
            many_dotted.push_str(" = 1\n");
        }
        assert!(parse_document(&many_dotted).is_err());

        let too_large = " ".repeat(MAX_TOML_BYTES + 1);
        assert!(parse_document(&too_large).is_err());
    }
}
