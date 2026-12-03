'use strict';
// Twenty-two editor palettes (12 dark, 10 soft light) after well-known themes,
// with clear separation between user functions, library calls, variables,
// properties, parameters, types, keywords and strings. scripts/build-aster.cjs
// generates the theme files from them; sources and licences are in THEMES.md.
// name, kind, editor, chrome, text, accent, muted, syntax roles
const s = (keyword, func, type, variable, property, string, number, tag, attribute, parameter, comment, operator, regex, library) =>
  ({ keyword, func, type, variable, property, string, number, tag, attribute, parameter, comment, operator, regex, ...(library ? { library } : {}) });
module.exports = [
  // --- Dark palettes (12) ---
  ['One Dark Pro','dark','#282c34','#21252b','#abb2bf','#61afef','#7f848e',
    s('#c678dd','#61afef','#e5c07b','#9cdcfe','#e06c75','#98c379','#d19a66','#e8767e','#d6a36e','#e5986e','#7f848e','#56b6c2','#56b6c2','#4ec9b0')],
  ['One Dark Obsidian','dark','#12161f','#0c0f16','#d7dee9','#e8b058','#78859a',
    s('#f2777a','#f0c46c','#56d1e0','#9bcbf5','#c696f2','#7ed48c','#ea9659','#68b5f8','#d89bf0','#e6a682','#72829a','#60cbd4','#f29cb8','#45ccb5')],
  ['One Dark Carbon','dark','#1c2128','#161a20','#cad3df','#5ccfe6','#7d899b',
    s('#56c8e0','#76d48e','#f086a2','#a8baf8','#ed926e','#e6c373','#c892f2','#eab06a','#6eb5f5','#e598b8','#77859a','#d690e8','#74d9c4','#62b2f5')],
  ['Dracula','dark','#282a36','#21222c','#f8f8f2','#bd93f9','#7a87b8',
    s('#ff79c6','#50fa7b','#8be9fd','#c6d8ff','#f2a3c7','#f1fa8c','#bd93f9','#ff79c6','#6ee7a8','#ffb86c','#6272a4','#ff79c6','#ff5555','#5de4c7')],
  ['Tokyo Night','dark','#1a1b26','#16161e','#c0caf5','#7aa2f7','#787c99',
    s('#bb9af7','#7aa2f7','#2ac3de','#a9c8f5','#73daca','#9ece6a','#ff9e64','#f7768e','#bb9af7','#e0af68','#565f89','#89ddff','#b4f9f8','#38d4c8')],
  ['Catppuccin Mocha','dark','#1e1e2e','#181825','#cdd6f4','#cba6f7','#a6adc8',
    s('#cba6f7','#89b4fa','#f9e2af','#f2cdcd','#f2a6b8','#a6e3a1','#fab387','#89b4fa','#f9e2af','#eba0ac','#9399b2','#89dceb','#f5c2e7','#68d3c8')],
  ['GitHub Dark','dark','#0d1117','#010409','#e6edf3','#2f81f7','#8b949e',
    s('#ff7b72','#d2a8ff','#ffa657','#a5d6ff','#79c0ff','#7ee787','#f0b469','#7ee787','#79c0ff','#f2b08a','#8b949e','#ff7b72','#56d4dd','#58c7c7')],
  // Added in Aster 2.0.0: JetBrains Darcula, Xcode Default (Dark), Noctis, Andromeda, Bluloco Dark.
  ['Darcula','dark','#2b2b2b','#313335','#a9b7c6','#4a88c7','#808080',
    s('#cc7832','#ffc66d','#20999d','#a9b7c6','#9876aa','#6a8759','#6897bb','#e8bf6a','#bbb529','#a9b7c6','#808080','#a9b7c6','#629755','#9876aa')],
  ['Xcode Dark','dark','#1f1f24','#292a30','#dfdfe0','#5d9bff','#7f8c98',
    s('#fc5fa3','#67b7a4','#5dd8ff','#dfdfe0','#a167e6','#fc6a5d','#d0bf69','#5dd8ff','#bf8555','#dfdfe0','#7f8c98','#dfdfe0','#fd8f3f','#d0a8ff')],
  ['Noctis','dark','#052529','#041d20','#b2cacd','#40d4e7','#5b858b',
    s('#df769b','#16a3b6','#d67e5c','#e4b781','#e4b781','#49e9a6','#7060eb','#e66533','#49d6e9','#e4b781','#5b858b','#df769b','#49e9a6','#49d6e9')],
  ['Andromeda','dark','#23262e','#1e2025','#d5ced9','#00e8c6','#746f77',
    s('#c74ded','#ffe66d','#7cb7ff','#00e8c6','#00e8c6','#96e072','#f39c12','#f92672','#ffe66d','#00e8c6','#a0a1a7','#ee5d43','#ee5d43','#ffe66d')],
  ['Bluloco Dark','dark','#262a31','#22252a','#abb2bf','#3691ff','#636d83',
    s('#10b1fe','#3fc56b','#ff6480','#abb2bf','#ce9887','#f9c859','#ff78f8','#3691ff','#ff936a','#8bcdef','#636d83','#7a82da','#f9c859','#3fc56b')],

  // --- Soft Light palettes (10) ---
  ['Latte Mist','light','#e6eef2','#dae4ea','#2a3440','#0f768a','#58697a',
    s('#0a738a','#6c34c4','#b83b3b','#1c529e','#a8620c','#247a44','#b8296e','#945b08','#6c34c4','#8a359e','#58697a','#0c6d8c','#b53d56','#147560')],
  ['Catppuccin Latte','light','#eff1f5','#e6e9ef','#4c4f69','#8839ef','#6c6f85',
    s('#8839ef','#1e66f5','#df8e1d','#374e78','#d20f39','#40a02b','#fe640b','#1e66f5','#df8e1d','#e64553','#7c7f93','#04a5e5','#ea76cb','#179299')],
  ['Latte Cream','light','#f4efe6','#eae2d5','#38322b','#0e7c70','#6b6257',
    s('#b5264c','#0b7c70','#3a4cc4','#5c4382','#c24c1a','#7c6306','#a8288a','#2255a8','#0b7c70','#9c4b14','#6e655a','#a8285e','#1e6e8c','#1a62a8')],
  ['One Light','light','#f8f8fa','#eaecef','#383a42','#4763eb','#696c77',
    s('#a626a4','#3b6ee8','#b87b00','#2c5385','#d94a3d','#3e8e41','#986801','#d94a3d','#986801','#8c4d1f','#696c77','#0184bc','#0184bc','#0e827d')],
  ['GitHub Light','light','#ffffff','#f6f8fa','#1f2328','#0969da','#59636e',
    s('#cf222e','#8250df','#953800','#1e4b85','#0550ae','#0a3069','#0550ae','#116329','#0550ae','#953800','#59636e','#cf222e','#116329','#0a7c76')],
  // Added in Aster 2.0.0: Tokyo Night Light, Bluloco Light, Flexoki Light, JetBrains IntelliJ Light, Xcode Default (Light).
  ['Tokyo Night Light','light','#e6e7ed','#d6d8df','#343b59','#2959aa','#707280',
    s('#65359d','#2959aa','#007197','#343b59','#0f4b6e','#385f0d','#965027','#8c4351','#65359d','#8f5e15','#888b94','#006c86','#3e6968','#006c86')],
  ['Bluloco Light','light','#f9f9f9','#e8e8e8','#383a42','#0099e1','#a0a1a7',
    s('#0098dd','#23974a','#d52753','#383a42','#a05a48','#c5a332','#ce33c0','#275fe4','#df631c','#40b8c5','#a0a1a7','#7a82da','#a05a48','#23974a')],
  ['Flexoki Light','light','#fffcf0','#f2f0e5','#100f0f','#24837b','#6f6e69',
    s('#66800b','#bc5215','#ad8301','#205ea6','#a02f6f','#24837b','#5e409d','#af3029','#ad8301','#5e409d','#878580','#6f6e69','#24837b','#af3029')],
  ['IntelliJ Light','light','#fcfcfd','#f2f3f5','#080808','#3574f0','#8c8c8c',
    s('#0033b3','#00627a','#007e8a','#080808','#871094','#067d17','#1750eb','#0033b3','#174ad4','#080808','#8c8c8c','#080808','#0037a6','#871094')],
  ['Xcode Light','light','#fbfbfd','#eeeef1','#1f1f24','#2f6fd0','#5d6c79',
    s('#9b2393','#326d74','#0b4f79','#1f1f24','#6c36a9','#c41a16','#1c00cf','#0b4f79','#815f03','#1f1f24','#5d6c79','#1f1f24','#643820','#3900a0')],
];
// Earlier labels (and their typos) open the closest kept palette, so a saved
// choice keeps working after the update. Palettes replaced in Aster 1.8.0 and
// 1.10.0 map to the nearest kept palette of the same kind.
module.exports.legacy = {
  'oceanic pro':'Catppuccin Mocha','neon cyan':'Catppuccin Mocha','nord polar':'One Dark Carbon','one dark':'One Dark Pro',
  'graphite pro':'One Dark Carbon','grafite pro':'One Dark Carbon','slate night':'Tokyo Night','slate nigth':'Tokyo Night',
  'pure black':'GitHub Dark','black':'GitHub Dark','crimson pro':'Catppuccin Mocha','ocean wave':'One Dark Obsidian','ocean wawe':'One Dark Obsidian',
  'amber ledger':'One Dark Obsidian','orchid dusk':'One Dark Carbon','evergreen terminal':'One Dark Obsidian',
  'git hab light':'GitHub Light','nord light':'Latte Mist','titanium':'Latte Mist','show gray':'Catppuccin Latte',
  'material light':'Latte Mist','material ligth':'Latte Mist','horizon light':'Latte Cream','cream light':'Latte Cream','ligth':'Catppuccin Latte',
  'sandstone studio':'Latte Cream','synthwave \'84':'Dracula',
  // Near-duplicates removed in Aster 1.3.0 open the palette they repeated.
  'monokai':'Dracula','material palenight':'Tokyo Night','shades of purple':'One Dark Obsidian',
  // Removed in Aster 1.8.0.
  'night owl':'Catppuccin Mocha','panda':'Catppuccin Mocha','gruvbox dark':'One Dark Obsidian','cobalt2':'One Dark Obsidian','synthwave 84':'Dracula',
  'everforest dark':'One Dark Carbon','rose pine moon':'One Dark Carbon','kanagawa wave':'One Dark Carbon','vitesse dark':'One Dark Carbon',
  'solarized light':'Latte Cream','ayu light':'Latte Cream',
  // Replaced in Aster 1.10.0 with higher-contrast, clearer syntax palettes.
  'nord':'One Dark Carbon','ayu mirage':'One Dark Obsidian','light owl':'Latte Mist',
};
