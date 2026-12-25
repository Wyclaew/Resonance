import { usePlayerStore } from "../store/usePlayerStore";

/** Çalan öğenin ait olduğu liste ve sesin o an akıp akmadığı. */
export function usePlayingList(): { playingId: string | null; moving: boolean } {
  const playingId = usePlayerStore((s) => s.current?.playlistId ?? null);
  // "loading" da hareketli sayılır: şarkı geçişinde gösterge kesilip başlamasın.
  const moving = usePlayerStore((s) => s.status === "playing" || s.status === "loading");
  return { playingId, moving };
}
