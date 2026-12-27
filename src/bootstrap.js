// Bootstrap lifecycle for Zotero 8–11 (classic bootstrapped plugin).
var FullTextTranslateFree;

function install() {}

async function startup({ id, version, rootURI }) {
  await Zotero.initializationPromise;
  await Zotero.unlockPromise;
  await Zotero.uiReadyPromise;
  Services.scriptloader.loadSubScript(rootURI + "fulltext-translate.js");
  FullTextTranslateFree.init({ id, version, rootURI });
  FullTextTranslateFree.addToAllWindows();
}

function onMainWindowLoad({ window }) {
  if (FullTextTranslateFree) FullTextTranslateFree.addToWindow(window);
}

function onMainWindowUnload({ window }) {}

function shutdown() {
  if (FullTextTranslateFree) {
    try {
      FullTextTranslateFree.removeFromAllWindows();
      FullTextTranslateFree.destroy();
    }
    catch (e) {
      Zotero.debug("[fulltext-translate] shutdown failed: " + e);
    }
  }
  FullTextTranslateFree = undefined;
}

function uninstall() {}