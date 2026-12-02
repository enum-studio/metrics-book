// jsdom lays nothing out, so it has no scrollIntoView; a test in the node environment has no Element.
if (typeof Element !== "undefined")
  Element.prototype.scrollIntoView = () => undefined;
