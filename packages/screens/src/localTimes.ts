const moment = /\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

/** The server doesn't know where a reader is, so it writes exact times. Here they become the reader's own. */
export const localTimes = (text: string) =>
  text.replace(moment, (time) =>
    new Date(time).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );
