'use client';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useBusiness } from './DashboardProvider';

interface CopilotMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
}

export function Copilot() {
  const business = useBusiness();
  const [messages, setMessages] = useState<CopilotMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const [viewport, setViewport] = useState<{ height: number; top: number } | null>(null);

  function closePanel() {
    restoreFocus.current = true;
    setIsOpen(false);
  }

  useEffect(() => {
    if (!isOpen) {
      if (restoreFocus.current) launcherRef.current?.focus();
      restoreFocus.current = false;
      return;
    }

    closeButtonRef.current?.focus();
    const visualViewport = window.visualViewport;
    function updateViewport() {
      if (visualViewport) {
        setViewport({ height: visualViewport.height, top: visualViewport.offsetTop });
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') closePanel();
    }
    function handleOutside(event: Event) {
      if (window.innerWidth >= 768) return;
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !launcherRef.current?.contains(target)) {
        setIsOpen(false);
      }
    }
    updateViewport();
    visualViewport?.addEventListener('resize', updateViewport);
    visualViewport?.addEventListener('scroll', updateViewport);
    document.addEventListener('keydown', handleEscape);
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('focusin', handleOutside);
    return () => {
      visualViewport?.removeEventListener('resize', updateViewport);
      visualViewport?.removeEventListener('scroll', updateViewport);
      document.removeEventListener('keydown', handleEscape);
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('focusin', handleOutside);
    };
  }, [isOpen]);

  async function handleSend() {
    if (!input.trim() || loading) return;
    const question = input.trim();
    setInput('');
    setMessages(prev => [...prev, { role: 'user', content: question, timestamp: new Date() }]);
    setLoading(true);

    try {
      const res = await fetch('/api/copilot/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, business_id: business.id }),
      });
      const data = await res.json();
      setMessages(prev => [...prev, {
        role: 'assistant',
        content: data.answer || 'I could not find an answer to that question.',
        timestamp: new Date(),
      }]);
    } catch {
      setMessages(prev => [...prev, {
        role: 'assistant',
        content: 'Something went wrong. Please try again.',
        timestamp: new Date(),
      }]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <button
        ref={launcherRef}
        onClick={() => isOpen ? closePanel() : setIsOpen(true)}
        className={`flex h-10 w-10 items-center justify-center rounded-full bg-brand text-white shadow-lg hover:bg-brand-600 transition md:fixed md:bottom-6 md:right-6 md:z-50 md:h-14 md:w-14 ${isOpen ? 'md:hidden' : ''}`}
        title="Ask Ace AI"
        aria-label="Ask Ace AI"
        aria-expanded={isOpen}
        aria-controls="dashboard-ace-panel"
      >
        <svg aria-hidden="true" className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
        </svg>
      </button>
      {isOpen && (
        <div
          id="dashboard-ace-panel"
          ref={panelRef}
          role="dialog"
          aria-label="Ace AI"
          className="fixed inset-x-3 top-[calc(var(--ace-viewport-top,0px)+4rem)] z-50 flex h-[calc(var(--ace-viewport-height,100dvh)-5rem)] max-h-[500px] flex-col rounded-2xl border border-gray-200 bg-white shadow-2xl md:inset-x-auto md:bottom-6 md:right-6 md:top-auto md:h-[500px] md:w-96"
          style={viewport ? { '--ace-viewport-height': `${viewport.height}px`, '--ace-viewport-top': `${viewport.top}px` } as CSSProperties : undefined}
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between rounded-t-2xl bg-brand px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-lg">&#10024;</span>
              <span className="text-sm font-bold text-white">Ace AI</span>
            </div>
            <button ref={closeButtonRef} onClick={closePanel} aria-label="Close Ace AI" className="rounded p-1 text-white/70 hover:text-white">
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Messages */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 space-y-3">
            {messages.length === 0 && (
              <div className="text-center text-sm text-gray-400 mt-8">
                <p className="text-2xl mb-2">&#10024;</p>
                <p className="font-medium text-gray-600">Ask me anything about your business</p>
                <p className="mt-1">Try: &quot;How many bookings today?&quot; or &quot;What was my revenue this week?&quot;</p>
              </div>
            )}
            {messages.map((msg, i) => (
              <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[80%] break-words rounded-xl px-3 py-2 text-sm ${
                  msg.role === 'user'
                    ? 'bg-brand text-white'
                    : 'bg-gray-100 text-gray-800'
                }`}>
                  {msg.content}
                </div>
              </div>
            ))}
            {loading && (
              <div className="flex justify-start">
                <div className="rounded-xl bg-gray-100 px-3 py-2 text-sm text-gray-400">
                  Thinking...
                </div>
              </div>
            )}
          </div>

          {/* Input */}
          <div className="shrink-0 border-t border-gray-100 px-3 py-3">
            <form onSubmit={(e) => { e.preventDefault(); handleSend(); }} className="flex gap-2">
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask about your business..."
                aria-label="Ask about your business"
                className="min-w-0 flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand"
                disabled={loading}
              />
              <button
                type="submit"
                aria-label="Send question"
                disabled={!input.trim() || loading}
                className="rounded-lg bg-brand px-3 py-2 text-white disabled:opacity-50"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                </svg>
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
