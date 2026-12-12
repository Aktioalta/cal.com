import { stringify } from "node:querystring";

import dayjs from "@calcom/dayjs";
import { getLocation } from "@calcom/lib/CalEventParser";
import logger from "@calcom/lib/logger";
import prisma from "@calcom/prisma";
import type {
  Calendar,
  CalendarServiceEvent,
  CalendarEvent,
  EventBusyDate,
  GetAvailabilityParams,
  IntegrationCalendar,
  NewCalendarEventType,
} from "@calcom/types/Calendar";
import type { CredentialPayload } from "@calcom/types/Credential";

import getAppKeysFromSlug from "../../_utils/getAppKeysFromSlug";
import type { ZohoAuthCredentials, ZohoCalendarListResp } from "../types/ZohoCalendar";
import { appKeysSchema as zohoKeysSchema } from "../zod";

class ZohoCalendarService implements Calendar {
  private integrationName = "";
  private log: typeof logger;
  auth: { getToken: () => Promise<ZohoAuthCredentials> };

  constructor(credential: CredentialPayload) {
    this.integrationName = "zoho_calendar";
    this.auth = this.zohoAuth(credential);
    this.log = logger.getSubLogger({
      prefix: [`[[lib] ${this.integrationName}`],
    });
  }

  private zohoAuth = (credential: CredentialPayload) => {
    let zohoCredentials = credential.key as ZohoAuthCredentials;

    const refreshAccessToken = async () => {
      try {
        const appKeys = await getAppKeysFromSlug("zohocalendar");
        const { client_id, client_secret } = zohoKeysSchema.parse(appKeys);
        const server_location = zohoCredentials.server_location;
        const params = {
          client_id,
          grant_type: "refresh_token",
          client_secret,
          refresh_token: zohoCredentials.refresh_token,
        };

        const query = stringify(params);

        const res = await fetch(`https://accounts.zoho.${server_location}/oauth/v2/token?${query}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
          },
        });

        const token = await res.json();

        // Revert if access_token is not present
        if (!token.access_token) {
          throw new Error("Invalid token response");
        }

        const key: ZohoAuthCredentials = {
          access_token: token.access_token,
          refresh_token: zohoCredentials.refresh_token,
          expires_in: Math.round(+new Date() / 1000 + token.expires_in),
          server_location,
        };
        await prisma.credential.update({
          where: { id: credential.id },
          data: { key },
        });
        zohoCredentials = key;
      } catch (err) {
        this.log.error("Error refreshing zoho token", err);
      }
      return zohoCredentials;
    };

    return {
      getToken: async () => {
        const isExpired = () => new Date(zohoCredentials.expires_in * 1000).getTime() <= new Date().getTime();
        return !isExpired() ? Promise.resolve(zohoCredentials) : refreshAccessToken();
      },
    };
  };

  private fetcher = async (endpoint: string, init?: RequestInit | undefined) => {
    const credentials = await this.auth.getToken();
    return fetch(`https://calendar.zoho.${credentials.server_location}/api/v1${endpoint}`, {
      method: "GET",
      ...init,
      headers: {
        Authorization: `Bearer ${credentials.access_token}`,
        "Content-Type": "application/json",
        ...init?.headers,
      },
    });
  };

  private getUserInfo = async () => {
    const credentials = await this.auth.getToken();
    const response = await fetch(`https://accounts.zoho.${credentials.server_location}/oauth/user/info`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${credentials.access_token}`,
        "Content-Type": "application/json",
      },
    });

    return this.handleData(response, this.log);
  };

  async createEvent(event: CalendarServiceEvent): Promise<NewCalendarEventType> {
    let eventId = "";
    let eventRespData;
    const [mainHostDestinationCalendar] = event.destinationCalendar ?? [];
    const calendarId = mainHostDestinationCalendar?.externalId;
    if (!calendarId) {
      throw new Error("no calendar id");
    }

    try {
      const query = stringify({
        eventdata: JSON.stringify({
          ...this.translateEvent(event),
          notify_attendee: 0,
        }),
      });

      const eventResponse = await this.fetcher(`/calendars/${calendarId}/events?${query}`, {
        method: "POST",
      });
      eventRespData = await this.handleData(eventResponse, this.log);
      eventId = eventRespData.events[0].uid as string;
    } catch (error) {
      this.log.error(error);
      throw error;
    }

    try {
      return {
        ...eventRespData.events[0],
        uid: eventRespData.events[0].uid as string,
        id: eventRespData.events[0].uid as string,
        type: "zoho_calendar",
        password: "",
        url: "",
        additionalInfo: {},
      };
    } catch (error) {
      this.log.error(error);
      await this.deleteEvent(eventId, event, calendarId);
      throw error;
    }
  }

  /**
   * @param uid
   * @param event
   * @returns
   */
  async updateEvent(uid: string, event: CalendarServiceEvent, externalCalendarId?: string) {
    const eventId = uid;
    let eventRespData;
    const [mainHostDestinationCalendar] = event.destinationCalendar ?? [];
    const calendarId = externalCalendarId || mainHostDestinationCalendar?.externalId;
    if (!calendarId) {
      this.log.error("no calendar id provided in updateEvent");
      throw new Error("no calendar id provided in updateEvent");
    }
    try {
      // needed to fetch etag
      const existingEventResponse = await this.fetcher(`/calendars/${calendarId}/events/${uid}`);
      const existingEventData = await this.handleData(existingEventResponse, this.log);

      const query = stringify({
        eventdata: JSON.stringify({
          ...this.translateEvent(event),
          etag: existingEventData.events[0].etag,
          notify_attendee: 0,
        }),
      });

      const eventResponse = await this.fetcher(`/calendars/${calendarId}/events/${uid}?${query}`, {
        method: "PUT",
      });
      eventRespData = await this.handleData(eventResponse, this.log);
    } catch (error) {
      this.log.error(error);
      throw error;
    }

    try {
      return {
        ...eventRespData.events[0],
        uid: eventRespData.events[0].uid as string,
        id: eventRespData.events[0].uid as string,
        type: "zoho_calendar",
        password: "",
        url: "",
        additionalInfo: {},
      };
    } catch (error) {
      this.log.error(error);
      await this.deleteEvent(eventId, event);
      throw error;
    }
  }

  /**
   * @param uid
   * @param event
   * @returns
   */
  async deleteEvent(uid: string, event: CalendarEvent, externalCalendarId?: string) {
    const [mainHostDestinationCalendar] = event.destinationCalendar ?? [];
    const calendarId = externalCalendarId || mainHostDestinationCalendar?.externalId;
    if (!calendarId) {
      this.log.error("no calendar id provided in deleteEvent");
      throw new Error("no calendar id provided in deleteEvent");
    }
    try {
      // needed to fetch etag
      const existingEventResponse = await this.fetcher(`/calendars/${calendarId}/events/${uid}`);
      const existingEventData = await this.handleData(existingEventResponse, this.log);

      const query = stringify({
        eventdata: JSON.stringify({
          uid,
          etag: existingEventData.events[0].etag,
          notify_attendee: 0,
        }),
      });

      const response = await this.fetcher(`/calendars/${calendarId}/events/${uid}?${query}`, {
        method: "DELETE",
        headers: {
          etag: existingEventData.events[0].etag,
        },
      });
      await this.handleData(response, this.log);
    } catch (error) {
      this.log.error(error);
      throw error;
    }
  }

  private parseEventDateTime = (dateTimeStr: string) => {
    if (/^\d{8}Z?$/.test(dateTimeStr)) {
      return dayjs.utc(dateTimeStr.slice(0, 8), "YYYYMMDD");
    }
    const parsed = dayjs(dateTimeStr, ["YYYYMMDD[T]HHmmssZ", "YYYYMMDD[T]HHmmssZZ", "YYYYMMDD[T]HHmmss"]);
    return parsed.isValid() ? parsed.utc() : dayjs.utc(dateTimeStr);
  };

  private async fetchCalendarEvents(range: { start: string; end: string }, calendarId: string) {
    const encodedId = encodeURIComponent(calendarId);
    const queryWithInstance = stringify({
      range: JSON.stringify(range),
      byinstance: "true",
    });
    let response = await this.fetcher(`/calendars/${encodedId}/events?${queryWithInstance}`);
    if (!response.ok) {
      this.log.warn("getUnavailability with byinstance=true failed, retrying without byinstance", {
        status: response.status,
        calendarId,
        range,
      });
      const fallbackQuery = stringify({ range: JSON.stringify(range) });
      response = await this.fetcher(`/calendars/${encodedId}/events?${fallbackQuery}`);
    }
    if (response.status === 204) {
      return { events: [] };
    }
    return this.handleData(response, this.log);
  }

  private async getUnavailability(
    range: { start: string; end: string },
    calendarId: string
  ): Promise<Array<{ start: string; end: string }>> {
    try {
      const data = await this.fetchCalendarEvents(range, calendarId);

      // Check for no data scenario
      if (!Array.isArray(data?.events) || data.events.length === 0) {
        this.log.warn("getUnavailability returned no events", { calendarId, range });
        return [];
      }

      const busySlots: Array<{ start: string; end: string }> = [];
      for (const event of data.events) {
        try {
          if (!event?.dateandtime?.start || !event?.dateandtime?.end) continue;
          // Zoho Calendar transparency: 0 = busy (add to free/busy), 1 = free
          if (event.transparency === 1 || event.transparency === "1") continue;

          const start = this.parseEventDateTime(event.dateandtime.start);
          let end = this.parseEventDateTime(event.dateandtime.end);
          if (!start.isValid() || !end.isValid()) {
            this.log.warn("getUnavailability skipped event with invalid dates", {
              calendarId,
              dateandtime: event.dateandtime,
            });
            continue;
          }
          if (event.isallday && !end.isAfter(start)) {
            end = start.add(1, "day");
          }
          busySlots.push({ start: start.toISOString(), end: end.toISOString() });
        } catch (eventError) {
          this.log.warn("getUnavailability skipped unparseable event", {
            calendarId,
            dateandtime: event?.dateandtime,
            error: eventError,
          });
        }
      }

      this.log.warn("getUnavailability summary", {
        calendarId,
        range,
        rawCount: data.events.length,
        busyCount: busySlots.length,
        sample: {
          transparency: data.events[0]?.transparency,
          isallday: data.events[0]?.isallday,
          dateandtime: data.events[0]?.dateandtime,
        },
      });

      return busySlots;
    } catch (error) {
      this.log.error("getUnavailability failed", { calendarId, range, error });
      return [];
    }
  }

  async getAvailability(params: GetAvailabilityParams): Promise<EventBusyDate[]> {
    const { dateFrom, dateTo, selectedCalendars } = params;

this.log.warn("getAvailability called", {
      dateFrom,
      dateTo,
      selectedCalendars: selectedCalendars.map((c) => ({
        integration: c.integration,
        externalId: c.externalId,
      })),
    });


    const selectedCalendarIds = selectedCalendars
      .filter((e) => e.integration === this.integrationName)
      .map((e) => e.externalId);
    if (selectedCalendarIds.length === 0 && selectedCalendars.length > 0) {
      // Only calendars of other integrations selected
      return Promise.resolve([]);
    }

    try {
      let queryIds = selectedCalendarIds;

      if (queryIds.length === 0) {
        queryIds = (await this.listCalendars()).map((e) => e.externalId) || [];
        if (queryIds.length === 0) {
          return Promise.resolve([]);
        }
      }

      if (!selectedCalendars[0]) return [];

      const originalStartDate = dayjs.utc(dateFrom);
      const originalEndDate = dayjs.utc(dateTo);
      const diff = originalEndDate.diff(originalStartDate, "days");

      if (diff <= 30) {
        const unavailabilityData = await Promise.all(
          queryIds.map((calendarId) =>
            this.getUnavailability(
              {
                start: originalStartDate.format("YYYYMMDD[T]HHmmss[Z]"),
                end: originalEndDate.format("YYYYMMDD[T]HHmmss[Z]"),
              },
              calendarId
            )
          )
        );

        return unavailabilityData.flat();
      } else {
        // Zoho Calendar events API range cannot exceed 31 days
        const busyData: EventBusyDate[] = [];

        const loopsNumber = Math.ceil(diff / 30);

        let startDate = originalStartDate;
        let endDate = originalStartDate.add(30, "days");

        for (let i = 0; i < loopsNumber; i++) {
          if (endDate.isAfter(originalEndDate)) endDate = originalEndDate;

          const unavailabilityData = await Promise.all(
            queryIds.map((calendarId) =>
              this.getUnavailability(
                {
                  start: startDate.format("YYYYMMDD[T]HHmmss[Z]"),
                  end: endDate.format("YYYYMMDD[T]HHmmss[Z]"),
                },
                calendarId
              )
            )
          );

          busyData.push(...unavailabilityData.flat());

          startDate = endDate.add(1, "minutes");
          endDate = startDate.add(30, "days");
        }

        return busyData;
      }
    } catch (error) {
      this.log.error(error);
      return [];
    }
  }

  async listCalendars(): Promise<IntegrationCalendar[]> {
    try {
      const resp = await this.fetcher(`/calendars`);
      const data = (await this.handleData(resp, this.log)) as ZohoCalendarListResp;
      const userInfo = await this.getUserInfo();
      const result = data.calendars
        .filter((cal) => {
          if (cal.privilege === "owner") {
            return true;
          }
          return false;
        })
        .map((cal) => {
          const calendar: IntegrationCalendar = {
            externalId: cal.uid ?? "No Id",
            integration: this.integrationName,
            name: cal.name || "No calendar name",
            primary: cal.isdefault,
            email: userInfo.Email ?? "",
          };
          return calendar;
        });

      if (result.some((cal) => !!cal.primary)) {
        return result;
      }

      // No primary calendar found, get primary calendar directly
      const respPrimary = await this.fetcher(`/calendars?category=own`);
      const dataPrimary = (await this.handleData(respPrimary, this.log)) as ZohoCalendarListResp;
      return dataPrimary.calendars.map((cal) => {
        const calendar: IntegrationCalendar = {
          externalId: cal.uid ?? "No Id",
          integration: this.integrationName,
          name: cal.name || "No calendar name",
          primary: cal.isdefault,
          email: userInfo.Email ?? "",
        };
        return calendar;
      });
    } catch (err) {
      this.log.error("There was an error contacting zoho calendar service: ", err);
      throw err;
    }
  }

  async handleData(response: Response, log: typeof logger) {
    const data = await response.json();
    if (!response.ok) {
      log.debug("zoho request with data", data);
      throw data;
    }
    log.debug("zoho request with data", data);
    return data;
  }

  private translateEvent = (event: CalendarServiceEvent) => {
    const zohoEvent = {
      title: event.title,
      description: event.calendarDescription,
      dateandtime: {
        start: dayjs(event.startTime).format("YYYYMMDDTHHmmssZZ"),
        end: dayjs(event.endTime).format("YYYYMMDDTHHmmssZZ"),
        timezone: event.organizer.timeZone,
      },
      // Workaround: Zoho Calendar API ignores notify_attendee=0 and still emails attendees
      attendees: undefined,
      isprivate: event.hideCalendarEventDetails ?? false,
      reminders: [
        {
          minutes: "-15",
            action: "popup",
          },
        ],
      location: event.location
        ? getLocation({
            videoCallData: event.videoCallData,
            additionalInformation: event.additionalInformation,
            location: event.location,
            uid: event.uid,
          })
        : undefined,
    };

    return zohoEvent;
  };
}

/**
 * Factory function that creates a Zoho Calendar service instance.
 * This is exported instead of the class to prevent internal types
 * from leaking into the emitted .d.ts file.
 */
export default function BuildCalendarService(credential: CredentialPayload): Calendar {
  return new ZohoCalendarService(credential);
}
