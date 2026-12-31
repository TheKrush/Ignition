import { useLayoutEffect, useRef, useState } from 'preact/hooks';

/** The preview owns a stable width even when the toggle appears. Measure the
 * collapsed text against that width, before reserving space for More. */
export function PendingPreview({ text }: { text: string }) {
  const preview = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const box = preview.current;
    const label = content.current;
    if (!box || !label || expanded) return;
    const measure = () => setClipped(label.scrollWidth > box.clientWidth || label.scrollHeight > label.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [text, expanded]);

  return (
    <span class={expanded ? 'pending-preview expanded' : 'pending-preview'} ref={preview}>
      <span class="text" title={text} ref={content}>{text}</span>
      {(expanded || clipped) && (
        <button type="button" class="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Less' : 'More'}
        </button>
      )}
    </span>
  );
}
