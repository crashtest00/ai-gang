import { applyEvent, emptyTranscript, withPrompt } from './transcript';

describe('the conversation', () => {
  it('joins consecutive text chunks into one reply and keeps running until the turn ends', () => {
    let t = withPrompt(emptyTranscript, 'hi');
    t = applyEvent(t, { type: 'text', text: 'Hel' });
    t = applyEvent(t, { type: 'text', text: 'lo' });
    expect(t.entries).toEqual([
      { kind: 'user', text: 'hi' },
      { kind: 'assistant', text: 'Hello' },
    ]);
    expect(t.running).toBe(true);
    t = applyEvent(t, { type: 'turn_end' });
    expect(t.running).toBe(false);
    expect(t.entries[2]).toEqual({ kind: 'turn-end', interrupted: false });
  });

  it('starts a new reply after a tool use, and marks an interrupted turn', () => {
    let t = applyEvent(emptyTranscript, { type: 'text', text: 'a' });
    t = applyEvent(t, { type: 'tool_use', name: 'read', input: '{}' });
    t = applyEvent(t, { type: 'text', text: 'b' });
    expect(t.entries.map((e) => e.kind)).toEqual(['assistant', 'tool', 'assistant']);
    t = applyEvent(t, { type: 'turn_end', reason: 'interrupted' });
    expect(t.entries[3]).toEqual({ kind: 'turn-end', interrupted: true });
  });

  it('shows an error event and stops running; an unknown type changes nothing', () => {
    const running = withPrompt(emptyTranscript, 'x');
    const failed = applyEvent(running, { type: 'error', message: 'the tool crashed' });
    expect(failed.running).toBe(false);
    expect(failed.entries[1]).toEqual({ kind: 'error', message: 'the tool crashed' });
    expect(applyEvent(running, { type: 'something-new' })).toBe(running);
  });
});
