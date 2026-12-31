import type { Page } from "@playwright/test";

export async function screen(page: Page, inspect: boolean) {
  return page.evaluate((inspect) => {
    const viewport = window.visualViewport;
    const width = viewport?.width ?? innerWidth;
    const height = viewport?.height ?? innerHeight;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const buttons =
      "button, [role=button], input:is([type=button], [type=submit], [type=reset], [type=image])";
    const popups =
      "dialog, [role=dialog], [role=alertdialog], menu, [role=menu], [role=listbox], [popover]";
    const controls = `${buttons}, ${popups}, a[href], input:not([type=hidden]), textarea, select, summary, [contenteditable=true], [role=menuitem], [role=option], [role=combobox], [role=tab], [role=checkbox], [role=switch]`;
    const notices = "[role=alert], [role=status], [aria-live]:not([aria-live=off])";
    const name = (el: HTMLElement) => {
      const labels = el
        .getAttribute("aria-labelledby")
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent)
        .join(" ")
        .trim();
      const field =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement;
      const label =
        el.getAttribute("aria-label") ||
        labels ||
        (field &&
          (Array.from(el.labels ?? [])
            .map((item) => item.textContent)
            .join(" ") ||
            el.getAttribute("placeholder"))) ||
        el.textContent ||
        el.title ||
        el.id;
      return String(label).replace(/\s+/g, " ").trim().slice(0, 120);
    };
    const elements = Array.from(
      document.querySelectorAll<HTMLElement>(
        inspect ? controls : `${controls}, h1, h2, h3, h4, h5, h6, [role=heading], ${notices}`,
      ),
    );
    const issues = new Set<string>();
    const visible: string[] = [];
    const parentsOf = (element: HTMLElement) => {
      const parents: HTMLElement[] = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement)
        parents.push(parent);
      return parents;
    };

    const clipArea = (element: HTMLElement, ancestors: HTMLElement[], bottom = top + height) => {
      const area = { left, top, right: left + width, bottom };
      // What floats isn't cut off by the boxes between it and the one it is placed in.
      let floats = getComputedStyle(element).position;
      for (const parent of ancestors) {
        if (parent === document.scrollingElement) continue;
        if (
          parent === document.body &&
          getComputedStyle(document.documentElement).overflow === "visible"
        )
          continue;
        const css = getComputedStyle(parent);
        const holds =
          css.transform !== "none" ||
          css.filter !== "none" ||
          /paint|layout|strict|content/.test(css.contain);
        if (!holds && (floats === "fixed" || (floats === "absolute" && css.position === "static")))
          continue;
        floats = css.position;
        const bounds = parent.getBoundingClientRect();
        if (css.overflowX !== "visible") {
          area.left = Math.max(area.left, bounds.left + parent.clientLeft);
          area.right = Math.min(area.right, bounds.left + parent.clientLeft + parent.clientWidth);
        }
        if (css.overflowY !== "visible") {
          area.top = Math.max(area.top, bounds.top + parent.clientTop);
          area.bottom = Math.min(area.bottom, bounds.top + parent.clientTop + parent.clientHeight);
        }
      }
      return area;
    };

    const scrollPositions = (ancestors: HTMLElement[]) =>
      ancestors
        .filter(
          (parent) =>
            parent.scrollWidth > parent.clientWidth || parent.scrollHeight > parent.clientHeight,
        )
        .map((parent) => {
          const root = parent === document.scrollingElement;
          const css = getComputedStyle(root ? document.documentElement : parent);
          const body = root ? getComputedStyle(document.body) : css;
          const userScroll = (overflow: string, bodyOverflow: string) =>
            /^(auto|scroll|overlay)$/.test(overflow) ||
            (root && overflow === "visible" && !/^(hidden|clip)$/.test(bodyOverflow));
          return {
            parent,
            x: parent.scrollLeft,
            y: parent.scrollTop,
            canX: userScroll(css.overflowX, body.overflowX),
            canY: userScroll(css.overflowY, body.overflowY),
          };
        });

    const restore = (positions: ReturnType<typeof scrollPositions>, onlyBlocked = false) => {
      for (const { parent, x, y, canX, canY } of positions) {
        if (!onlyBlocked || !canX || !canY)
          parent.scrollTo({
            left: onlyBlocked && canX ? parent.scrollLeft : x,
            top: onlyBlocked && canY ? parent.scrollTop : y,
            behavior: "instant",
          });
      }
    };

    const clipped = (element: HTMLElement, ancestors: HTMLElement[], bottom = top + height) => {
      const rect = element.getBoundingClientRect();
      const area = clipArea(element, ancestors, bottom);
      const x = Math.max(rect.left, area.left);
      const y = Math.max(rect.top, area.top);
      const r = Math.min(rect.right, area.right);
      const b = Math.min(rect.bottom, area.bottom);
      const inside = r > x && b > y;
      const outside =
        rect.left < area.left - 1 ||
        rect.right > area.right + 1 ||
        rect.top < area.top - 1 ||
        rect.bottom > area.bottom + 1;
      // A link over two lines doesn't fill the box around both.
      const lines = Array.from(element.getClientRects());
      const points = [0.1, 0.5, 0.9]
        .flatMap((col) =>
          [0.1, 0.5, 0.9].map((row) => ({ x: x + (r - x) * col, y: y + (b - y) * row })),
        )
        .filter(
          (point) =>
            inside &&
            lines.some(
              (box) =>
                point.x >= box.left &&
                point.x <= box.right &&
                point.y >= box.top &&
                point.y <= box.bottom,
            ),
        );
      const over = points.flatMap((point) => {
        const hit = document.elementFromPoint(point.x, point.y);
        return hit &&
          !element.contains(hit) &&
          !hit.contains(element) &&
          !(hit instanceof HTMLLabelElement && hit.control === element)
          ? [hit]
          : [];
      });
      // What a person opened lies over the page on purpose.
      const blocking = over.filter((hit) => {
        const popup = hit.closest(popups);
        return !popup || popup.contains(element);
      });
      // A button that fills its card has the card's own text and buttons above it.
      const card = element.parentElement;
      const around = card?.getBoundingClientRect();
      const fills =
        around &&
        getComputedStyle(element).position === "absolute" &&
        Math.abs(around.width - rect.width) <= 4 &&
        Math.abs(around.height - rect.height) <= 4 &&
        blocking.every((hit) => card?.contains(hit));
      return {
        inside,
        outside,
        covered: blocking.length > 0 && !(fills && over.length < points.length),
        behind: over.length > blocking.length,
      };
    };
    const root = document.scrollingElement;
    const pageWidth = Math.max(document.documentElement.scrollWidth, root?.scrollWidth ?? 0);
    if (pageWidth > width + 1) {
      const extra = pageWidth - width;
      let range = 0;
      if (root instanceof HTMLElement) {
        const positions = scrollPositions([root]);
        if (positions[0]?.canX) {
          root.scrollTo({ left: extra, behavior: "instant" });
          const right = root.scrollLeft;
          root.scrollTo({ left: -extra, behavior: "instant" });
          range = right - root.scrollLeft;
          restore(positions);
        }
      }
      if (range < extra - 1)
        issues.add(`Page wider than screen (${pageWidth}px / ${Math.round(width)}px)`);
    }
    if (inspect) {
      // Name the wide box without listing every row of a table or every line of a code block.
      const wide = new WeakSet<Element>();
      for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
        if (element.parentElement && wide.has(element.parentElement)) {
          wide.add(element);
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (
          rect.width > width + 1 &&
          rect.height > 1 &&
          element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        ) {
          const ancestors = parentsOf(element);
          const positions = scrollPositions(ancestors);
          let leftReachable = false;
          let rightReachable = false;
          for (const inline of ["start", "end"] as const) {
            element.scrollIntoView({ block: "nearest", inline, behavior: "instant" });
            restore(positions, true);
            const area = clipArea(element, ancestors);
            const bounds = element.getBoundingClientRect();
            leftReachable ||= bounds.left >= area.left - 1 && bounds.left < area.right;
            rightReachable ||= bounds.right <= area.right + 1 && bounds.right > area.left;
          }
          restore(positions);
          if (leftReachable && rightReachable) continue;
          wide.add(element);
          const kind = element.getAttribute("role") || element.localName;
          issues.add(
            `Wider than screen: ${`${kind} ${name(element)}`.trim()} (${Math.round(rect.width)}px / ${Math.round(width)}px)`,
          );
        }
      }
    }
    for (const element of elements) {
      if (
        !element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        element.closest("[inert], [aria-hidden=true], [aria-busy=true]")
      )
        continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      const ancestors = parentsOf(element);
      const control = element.matches(controls);
      const kind = element.matches(notices)
        ? "notice"
        : element.getAttribute("role") || element.localName;
      const label = `${kind} ${name(element)}`.trim();
      const initial = clipped(element, ancestors);
      if (!inspect && initial.inside && visible.length < 80)
        visible.push(
          `${label}${element === document.activeElement ? " [focused]" : ""}${initial.outside ? " [cut off]" : ""}${control && initial.covered ? " [covered]" : control && initial.behind ? " [behind a menu or dialog]" : ""}`,
        );
      // Without a word, what is wholly cut off would be missing from the answer.
      if (!control || (!inspect && initial.inside)) continue;
      // The size is for fingers; a mouse needs less.
      if (
        inspect &&
        navigator.maxTouchPoints > 1 &&
        element.matches(buttons) &&
        (rect.width < 43.9 || rect.height < 43.9)
      )
        issues.add(`Under 44 px: ${label} (${Math.round(rect.width)}×${Math.round(rect.height)})`);
      if (!initial.outside && !initial.covered) continue;

      // Try real scroll positions, then put every scroller back where the person left it.
      const positions = scrollPositions(ancestors);
      // The end of a page that scrolls can be pulled above a phone's keyboard; what stays in place can't.
      const root = positions.find(
        ({ parent, canY }) =>
          parent === document.scrollingElement && canY && parent.scrollHeight > parent.clientHeight,
      );
      const stays = [element, ...ancestors].some((item) =>
        /^(fixed|sticky)$/.test(getComputedStyle(item).position),
      );
      const lowest = root && !stays ? Math.max(innerHeight, top + height) : top + height;
      let fits = !initial.outside && !initial.covered;
      let covered = initial.covered;
      let canFit = !initial.outside;
      for (const block of ["center", "end", "start"] as const) {
        if (fits) break;
        element.scrollIntoView({ block, inline: "nearest", behavior: "instant" });
        restore(positions, true);
        const trial = clipped(element, ancestors, lowest);
        canFit ||= !trial.outside;
        covered ||= trial.covered;
        fits = !trial.outside && !trial.covered;
      }
      restore(positions);
      if (!fits)
        issues.add(
          `${canFit && covered ? "Covered" : "Outside visible area and unreachable"}: ${label}`,
        );
    }
    return { visible, issues: [...issues] };
  }, inspect);
}

/** Where a click reaches the element: its middle if that is free. Runs inside the page. */
export function freePoint(element: Element) {
  const find = () => {
    const rect = element.getBoundingClientRect();
    const bottom = window.visualViewport?.height ?? innerHeight;
    let under = false;
    for (const row of [0.5, 0.1, 0.9]) {
      for (const col of [0.5, 0.1, 0.9]) {
        const x = rect.left + rect.width * col;
        const y = rect.top + rect.height * row;
        const hit = document.elementFromPoint(x, y);
        if (
          !hit ||
          !(element.contains(hit) || (hit instanceof HTMLLabelElement && hit.control === element))
        )
          continue;
        if (y < bottom)
          return { x: x - rect.left - element.clientLeft, y: y - rect.top - element.clientTop };
        under = true;
      }
    }
    return under ? ("keyboard" as const) : undefined;
  };
  const found = find();
  if (found && found !== "keyboard") return found;
  element.scrollIntoView({ block: "center", behavior: "instant" });
  return find();
}

/** A phone's keyboard lies over the page: only the visible part shrinks, the layout keeps its height. Runs inside the page. */
export function keyboardKeys(height: number) {
  const viewport = window.visualViewport;
  const full = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")?.get;
  if (!viewport || !full) return;
  if (height)
    Object.defineProperty(viewport, "height", {
      configurable: true,
      get: () => full.call(viewport) - height,
    });
  else Reflect.deleteProperty(viewport, "height");
  const draw = () => {
    document.getElementById("try-keyboard")?.remove();
    if (!height) return;
    const keys = document.createElement("div");
    keys.id = "try-keyboard";
    keys.setAttribute("aria-hidden", "true");
    // Above menus and dialogs. It is only for the pictures: clicks and checks go by the visible height.
    keys.popover = "manual";
    keys.style.cssText = `position:fixed;inset:auto 0 0 0;width:100%;height:${height}px;margin:0;border:0;padding:0;background:#8a8f98;pointer-events:none`;
    document.documentElement.append(keys);
    keys.showPopover();
  };
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", draw, { once: true });
  else draw();
  viewport.dispatchEvent(new Event("resize"));
}
