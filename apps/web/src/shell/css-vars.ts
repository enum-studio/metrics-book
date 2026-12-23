/** Sets custom properties through the CSSOM; the CSP refuses style attributes. */
export const vars =
  (values: Record<`--${string}`, string>) => (element: HTMLElement | null) => {
    for (const [key, value] of Object.entries(values))
      element?.style.setProperty(key, value);
  };
