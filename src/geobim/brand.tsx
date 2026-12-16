/**
 * geoBIM.app brand for the header (georef.geobim.app): the mark and the
 * "geoBIM.app" wordmark as on geobim.app (geobim-app/geobim-site,
 * static/img/mark.svg, .brand in static/css/site.css). The brand is always
 * written "geoBIM.app", never "geoBIM".
 */

import markIcon from "./icons/mark.svg";
import "./brand.css";

export function GeoBimBrand() {
  return (
    <a
      href="https://geobim.app"
      target="_blank"
      rel="noreferrer noopener"
      aria-label="geoBIM.app"
      className="geobim-brand flex shrink-0 items-center gap-2 rounded-sm text-[20px] text-slate-900 no-underline outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
    >
      <img src={markIcon} alt="" width={32} height={32} className="size-8" />
      <span aria-hidden>
        <span className="font-light text-slate-500">geo</span>
        <b className="font-bold">BIM</b>
        <span className="font-light text-slate-500">.app</span>
      </span>
    </a>
  );
}
