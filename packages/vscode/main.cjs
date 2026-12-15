'use strict';

/**
 * The entry VS Code loads.
 *
 * VS Code loads an extension with `require`, and hands it its API only through
 * `require('vscode')`, which an ES module cannot reach: the name is served by
 * the extension host's loader, not by a file. Everything else in this package
 * is an ES module, as the rest of Interlock is, so this entry takes the API and
 * passes it in.
 */

const vscode = require('vscode');

/** @type {{ dispose(): void } | undefined} */
let running;

exports.activate = async (context) => {
  const { activate } = await import('./dist/extension.js');
  running = await activate(context, vscode);
};

exports.deactivate = () => {
  running?.dispose();
  running = undefined;
};
