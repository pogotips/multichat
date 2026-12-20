// The patched parseChatData must leave YouTube's default "Top chat" view for
// the "Live chat" (all messages) view — Top chat hides messages, which is how
// viewers' messages went missing on 2026-12-17.
import { describe, it, expect } from 'vitest';
import { parseChatData } from 'youtube-chat/dist/parser.js';

const view = (title, selected, token) => ({
  title,
  selected,
  continuation: { reloadContinuationData: { continuation: token } },
});

function response({ views, next = 'NEXT' } = {}) {
  const liveChatContinuation = {
    continuations: [{ invalidationContinuationData: { continuation: next } }],
  };
  if (views) {
    liveChatContinuation.header = {
      liveChatHeaderRenderer: { viewSelector: { sortFilterSubMenuRenderer: { subMenuItems: views } } },
    };
  }
  return { continuationContents: { liveChatContinuation } };
}

describe('parseChatData chat view selection', () => {
  it('hops to the unselected second view when Top chat is selected', () => {
    const [, cont] = parseChatData(response({ views: [view('Top chat', true, 'TOP'), view('Live chat', false, 'ALL')] }));
    expect(cont).toBe('ALL');
  });

  it('selects by position, not by (localized) title', () => {
    const [, cont] = parseChatData(response({ views: [view('Top-Chat', true, 'TOP'), view('Livechat', false, 'ALL')] }));
    expect(cont).toBe('ALL');
  });

  it('keeps polling normally once the all-messages view is selected', () => {
    const [, cont] = parseChatData(response({ views: [view('Top chat', false, 'TOP'), view('Live chat', true, 'ALL')] }));
    expect(cont).toBe('NEXT');
  });

  it('keeps the normal continuation when there is no header', () => {
    const [, cont] = parseChatData(response());
    expect(cont).toBe('NEXT');
  });

  it('keeps the normal continuation on an unexpected selector shape', () => {
    expect(parseChatData(response({ views: [view('Only', true, 'X')] }))[1]).toBe('NEXT');
    expect(parseChatData(response({ views: [view('Top chat', true, 'TOP'), { title: 'Live chat', selected: false }] }))[1]).toBe('NEXT');
  });
});
