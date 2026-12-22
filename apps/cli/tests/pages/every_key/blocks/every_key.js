/* global mb, document */
// The least a drawing does: it takes the data and says so.
mb.onData(() => {
  document.body.textContent = "drawn";
});
