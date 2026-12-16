---
name: comment-threads
description: Read the comment threads in a Markdown document and reply to one, in place, as the session's own identity. Use whenever a task asks you to read, review, answer or reply to comments, threads or discussion inside a stored document.
---

# Comment threads in a Markdown document

A thread is two plain-Markdown pieces: a **marker** in the prose and a **block**, an
HTML comment, usually at the end of the file. Any editor, person or agent can read and
write both. This skill covers two operations: **read** every thread, **reply** to one.
Opening a thread and resolving one are not part of it. Work on the file itself; there is
no index, sidecar file or service.

## The format

A marker is an ordinary link, either `[💬](#md-thread-<id>)` (open) or
`[✅](#md-thread-<id>)` (resolved):

```
The estimate holds through Q3 [💬](#md-thread-c1) but not beyond.
```

A block:

```
<!--
@thread c1
@status open

[<author> | <timestamp>]
First message body, one or more lines.

[<author> | <timestamp>]
Second message body.
-->
```

## What counts as a thread

Lines are split on `\n` only. A block is recognised when all of these hold:

1. It opens at a line that is exactly `<!--` (leading indent allowed) and closes at the
   first following line that is exactly `-->` at the same indent. Every line between
   them starts with that indent, or is empty.
2. It has `@thread <id>` with a non-empty id, and `@status open` or `@status resolved`.
3. Before the first message, every non-blank line is an `@` directive. Unknown directives
   (`@foo bar`) are tolerated and ignored.
4. A message header is a whole line `[<author> | <timestamp>]`: the author has no `|` and
   no `]`, then a space, `|`, a space, then the timestamp text, then `]`. A message's body
   is every line up to the next header or the closing line. In a body, `--\>` stands for
   `-->`; read it as `-->`.

Anything else that is an HTML comment is not a thread: a block missing `@thread` or a
valid `@status`, a block with other text before its first message, a one-line comment
such as `<!-- note -->`, and an opening line with no closing line. These are not errors,
you do not report them as threads, and you never change them.

## Pairing markers with blocks

- A thread's **ordinal** is its position among recognised blocks with the same id, in
  document order, starting at 0.
- The nth block for an id pairs with the nth marker for that id, in document order.
- A block with no marker at its ordinal is **orphaned**: report "no marker".
- A marker with no block at its ordinal is **dangling**: a surplus marker for a shared id,
  or any marker for an id with no block. List it with its id and position. It is not an
  error. Never create a block for it and never remove it.

## Read

Given a file path, read the file and report, in document order, for each recognised block:

- the thread id and its ordinal;
- the status;
- each message's author, timestamp and body, in order;
- its paired marker and the prose around it, or "no marker".

Then list the dangling markers. If the file contains `\r\n`, say so: a block whose lines
end in `\r\n` has no line that is exactly `<!--`, so it is not recognised and you list no
thread for it. Its markers, which are still found, are then listed as dangling.

## Reply

A reply appends one message to one thread. It changes status and markers in no way, and
it works on a resolved thread as on an open one.

### 1. Check the author

The author is `<agentId>:<sessionId>`, both parts taken from what this session was
dispatched with. Never invent, guess or substitute a part, and never use a role word.
If either part is missing or empty, or contains `|` or `]`, stop: say which part and why,
and leave the file untouched.

### 2. Name the thread

Name the thread by id, plus its ordinal when several blocks share the id. Stop, naming
the cause and writing nothing, if the id matches no recognised block, if it matches
several and no ordinal was given, or if the ordinal is out of range.

### 3. Prepare the body

- Write each `-->` in the body as `--\>`.
- If a body line is, as a whole, shaped like a message header (`[x | y]`, author without
  `|` or `]`), start that line with one space, so it stays part of this message.

### 4. Insert the message

Edit the stored file in place, at the path you were given, with your ordinary file-editing
ability. Make the edit a targeted insertion into the file as it is when you write, not a
rewrite of the file from an earlier read. Anchor the edit on the thread's last lines
through its closing line, taking enough of them that the text is unique in the file.

Insert immediately before the block's closing `-->` line:

- a blank line, unless the block has no messages yet, in which case the header goes
  directly after the blank line that follows `@status`;
- the header `[<author> | <timestamp>]`;
- the body lines.

The blank line is added in every case, even when the previous message's body already ends
in a blank line. Give the header and every body line the same indent as the block's
opening `<!--` line. Blank lines (the separator line and any blank body line) are written
empty, with no indent. The timestamp is an ISO 8601 date-time with a numeric UTC offset,
taken when you write, for example `2026-09-10T14:31:05+02:00`.

Change nothing else: not other threads, earlier messages, the status, markers, unknown
directives or prose. Do not rewrite the block from the parsed thread, which would drop
directives you do not know.

Write no other file: no copy, no sidecar, no upload. If the write is refused, or the path
is outside what you may write, report the refusal and stop. Try no other route.

### 5. Check what you wrote

Read the file again and parse it as above. Confirm that the thread you named now ends
with the message you wrote and that no other recognised thread differs from before. If
that fails, say the reply is not present, or what differs, and do not report success. On
success, report the thread id and its new message count.
