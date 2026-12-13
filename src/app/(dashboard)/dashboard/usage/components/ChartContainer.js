"use client";

import { useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";

/**
 * Measures its content box with ResizeObserver and only renders children
 * once it has a positive size.
 *
 * Why not recharts' ResponsiveContainer: its context provider returns null
 * whenever the measured size is non-positive, and its `useElementSize`
 * hook records a 0x0 measurement when the element mounts inside a
 * `display:none` subtree (e.g. a hidden tab). The ResizeObserver then
 * only fires on the next *size change* — remounting an already-visible
 * container at the same size may deliver no event, leaving the chart
 * blank until a window resize. This wrapper re-measures on every mount,
 * effect run, and `visibilitychange`, and ignores zero sizes instead of
 * caching them, so returning to a tab always recovers.
 */
export default function ChartContainer({ height, children, className }) {
  const ref = useRef(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;

    const measure = () => {
      // clientWidth reflects the real layout box even under a scaled ancestor.
      const width = el.clientWidth;
      const h = height ?? el.clientHeight;
      // Ignore zero measurements: they mean "hidden / not laid out yet",
      // not a real size. Caching them is what strands the chart at 0x0.
      if (width > 0 && h > 0) {
        setSize((prev) =>
          prev.width === width && prev.height === h ? prev : { width, height: h }
        );
      }
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    const onVisible = () => {
      if (document.visibilityState === "visible") measure();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [height]);

  const measuredHeight = height ?? size.height;

  return (
    <div
      ref={ref}
      className={className}
      style={{
        width: "100%",
        height: measuredHeight > 0 ? measuredHeight : height,
        minHeight: height ?? undefined,
        position: "relative",
      }}
    >
      {size.width > 0 && measuredHeight > 0
        ? typeof children === "function"
          ? children({ width: size.width, height: measuredHeight })
          : children
        : null}
    </div>
  );
}

ChartContainer.propTypes = {
  height: PropTypes.number,
  children: PropTypes.oneOfType([PropTypes.node, PropTypes.func]),
  className: PropTypes.string,
};
