import { useSyncExternalStore } from "react";

const MOBILE_LAYOUT_QUERY = "(max-width: 660px)";

let mobileLayoutMedia: MediaQueryList | undefined;

function mobileMedia() {
  mobileLayoutMedia ??= window.matchMedia(MOBILE_LAYOUT_QUERY);
  return mobileLayoutMedia;
}

function subscribe(onStoreChange: () => void) {
  const media = mobileMedia();
  media.addEventListener("change", onStoreChange);
  return () => media.removeEventListener("change", onStoreChange);
}

function getSnapshot() {
  return mobileMedia().matches;
}

export function useMobileLayout() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
