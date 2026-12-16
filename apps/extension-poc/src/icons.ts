/**
 * PROTOTYPE. The desktop app's icons, for the sidebar and the pop-out tab: Material Symbols
 * Rounded at weight 700, the set `packages/ui/src/icons.tsx` uses, under the same roles. The
 * Claude mark is copied from `apps/web/src/components/Icons.tsx`.
 */
import arrowForwardSvg from "@material-symbols/svg-700/rounded/arrow_forward.svg?raw";
import attachFileSvg from "@material-symbols/svg-700/rounded/attach_file.svg?raw";
import boltFillSvg from "@material-symbols/svg-700/rounded/bolt-fill.svg?raw";
import chatBubbleSvg from "@material-symbols/svg-700/rounded/chat_bubble.svg?raw";
import chatSvg from "@material-symbols/svg-700/rounded/chat.svg?raw";
import contentCopySvg from "@material-symbols/svg-700/rounded/content_copy.svg?raw";
import moreHorizSvg from "@material-symbols/svg-700/rounded/more_horiz.svg?raw";
import rotateRightSvg from "@material-symbols/svg-700/rounded/rotate_right.svg?raw";
import thumbDownFillSvg from "@material-symbols/svg-700/rounded/thumb_down-fill.svg?raw";
import thumbDownSvg from "@material-symbols/svg-700/rounded/thumb_down.svg?raw";
import thumbUpFillSvg from "@material-symbols/svg-700/rounded/thumb_up-fill.svg?raw";
import thumbUpSvg from "@material-symbols/svg-700/rounded/thumb_up.svg?raw";
import checkSvg from "@material-symbols/svg-700/rounded/check.svg?raw";
import chevronLeftSvg from "@material-symbols/svg-700/rounded/chevron_left.svg?raw";
import chevronRightSvg from "@material-symbols/svg-700/rounded/chevron_right.svg?raw";
import closeSvg from "@material-symbols/svg-700/rounded/close.svg?raw";
import deployedCodeSvg from "@material-symbols/svg-700/rounded/deployed_code.svg?raw";
import dockToRightSvg from "@material-symbols/svg-700/rounded/dock_to_right.svg?raw";
import editSvg from "@material-symbols/svg-700/rounded/edit.svg?raw";
import frameInspectSvg from "@material-symbols/svg-700/rounded/frame_inspect.svg?raw";
import historySvg from "@material-symbols/svg-700/rounded/history.svg?raw";
import keyboardArrowDownSvg from "@material-symbols/svg-700/rounded/keyboard_arrow_down.svg?raw";
import lanSvg from "@material-symbols/svg-700/rounded/lan.svg?raw";
import myLocationSvg from "@material-symbols/svg-700/rounded/my_location.svg?raw";
import openInNewSvg from "@material-symbols/svg-700/rounded/open_in_new.svg?raw";
import photoCameraSvg from "@material-symbols/svg-700/rounded/photo_camera.svg?raw";
import scanSvg from "@material-symbols/svg-700/rounded/scan.svg?raw";
import searchSvg from "@material-symbols/svg-700/rounded/search.svg?raw";
import stacksSvg from "@material-symbols/svg-700/rounded/stacks.svg?raw";
import starFillSvg from "@material-symbols/svg-700/rounded/star-fill.svg?raw";
import starSvg from "@material-symbols/svg-700/rounded/star.svg?raw";
import editSquareSvg from "@material-symbols/svg-700/rounded/edit_square.svg?raw";

const stroke = (path: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

/** Named by what they mean here. The comment gives the desktop app's name for the same glyph. */
const ICONS = {
  comment: chatBubbleSvg, // ChatCircleIcon
  check: checkSvg,
  close: closeSvg, // XIcon
  model: deployedCodeSvg, // CubeIcon
  sidebar: dockToRightSvg, // SidebarIcon
  log: historySvg, // ClockCounterClockwiseIcon
  chevron: keyboardArrowDownSvg, // CaretDownIcon
  location: myLocationSvg, // CrosshairIcon
  open: openInNewSvg, // ArrowSquareOutIcon
  picture: photoCameraSvg, // CameraIcon
  stack: stacksSvg, // StackIcon
  scan: scanSvg, // ScanIcon
  edit: editSvg, // PencilSimpleIcon
  // The desktop composer's Stop, an outlined rounded square: StopIcon in packages/ui/src/icons.tsx.
  stop: stroke("M4.5 6.5a2 2 0 0 1 2 -2h11a2 2 0 0 1 2 2v11a2 2 0 0 1 -2 2h-11a2 2 0 0 1 -2 -2z"),
  // Steer the running turn, the composer's button while text is typed: the send arrow mirrored,
  // turning up and onward into the run in progress.
  steer: stroke("M6 18v-6a3 3 0 0 1 3 -3h10l-4 -4m0 8l4 -4"),
  "new-thread": editSquareSvg, // NotePencilIcon, the desktop's new thread
  arrow: arrowForwardSvg, // ArrowRightIcon
  fit: frameInspectSvg, // ZoomScanIcon, the desktop viewer's Fit
  parts: lanSvg, // TreeStructureIcon, the desktop viewer's parts chip
  bolt: boltFillSvg, // LightningIcon, weight fill
  "chevron-right": chevronRightSvg, // CaretRightIcon
  "chevron-left": chevronLeftSvg, // CaretLeftIcon
  search: searchSvg, // MagnifyingGlassIcon
  star: starSvg, // StarIcon
  "star-fill": starFillSvg, // StarIcon, weight fill
  attach: attachFileSvg, // PaperclipIcon
  chat: chatSvg, // ChatIcon, the review comments card's and the comments button's mark
  copy: contentCopySvg, // CopyIcon
  more: moreHorizSvg, // DotsThreeIcon
  redo: rotateRightSvg, // ArrowClockwiseIcon, Redo with feedback
  "thumb-up": thumbUpSvg, // ThumbsUpIcon
  "thumb-up-fill": thumbUpFillSvg,
  "thumb-down": thumbDownSvg, // ThumbsDownIcon
  "thumb-down-fill": thumbDownFillSvg,
  // The desktop composer's send mark, a stroke icon there too: ArrowElbowDownLeftIcon.
  send: stroke("M18 6v6a3 3 0 0 1 -3 3h-10l4 -4m0 8l-4 -4"),
  claude:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 257" preserveAspectRatio="xMidYMid"><path fill="#d97757" d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z"/></svg>',
} as const;
export type IconName = keyof typeof ICONS;

const parser = new DOMParser();

/** One icon as an inline SVG that takes the text color. The markup comes from this bundle only. */
export function icon(name: IconName, className = "icon") {
  const svg = parser.parseFromString(ICONS[name], "image/svg+xml").querySelector("svg");
  if (!svg) throw new Error(`Icon ${name} has no svg element.`);
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  return document.importNode(svg, true);
}
