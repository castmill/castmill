---
sidebar_position: 5
title: Widgets
description: See which widgets your organization can use, connect widgets to external services and upload your own widgets.
---

# Widgets

Widgets are the building blocks of playlists. Every playlist item is a widget with its own options: an image, a video, a web page, a weather forecast, a news feed and so on. This page explains how to work with the widgets available to your organization. To build your own widgets, see [Building widgets](/docs/developers/widgets/overview).

## The widgets list

Open **Content → Widgets**. The list shows each widget's **Name**, its type, its **Availability** and its **Update Interval** (how often the widget fetches new data, for widgets that do).

**Availability** tells you where the widget comes from:

| Availability | Meaning |
| --- | --- |
| **System** | Included with Castmill and offered on every network |
| **Network** | Added by your network administrator for organizations in the network |
| **This organization** | Uploaded by your organization; only your organization can use it |

<Screenshot src="widgets-list" alt="The widgets list with the system widgets, their type, availability and update interval" />

Use **View Details** to inspect a widget. The details show the **Template**, **Options Schema**, **Data Schema**, **Translations**, bundled **Assets** and, for widgets that connect to external services, **Integrations**.

<Screenshot src="widgets-details" alt="The details of the QR Code widget with its template" />

## Built-in widgets

Castmill includes these system widgets:

| Widget | What it shows |
| --- | --- |
| Image | An image from your media library |
| Video | A video from your media library |
| [Messages](#messages) | One announcement or a sequence of up to 10 messages, with an optional photo or video background |
| Web | A web page |
| Weather | Current weather, the next hours and the week from Open-Meteo, coloured by temperature (see [Weather](#weather)) |
| QR Code | A QR code for a URL or text |
| Stock Ticker | Stock quotes from Finnhub; needs a Finnhub API key |
| RSS News | Headlines from an RSS feed |
| Spotify Now Playing | The track currently playing on a Spotify account; needs a Spotify connection |
| Layout Widget | A [layout](./layouts.md), with a playlist in each zone |
| Location Display | A demonstration widget that shows the location you choose |
| Intro | The welcome content placed on newly registered devices |

Your network administrator decides which widgets your organization can use, so your list can differ. Image, Video and Layout Widget are core widgets and are always available, because media and layouts depend on them.

### Messages

Use **Messages** to show an announcement or several notices in one playlist item. Each message has a headline and an optional supporting line. All messages share the same background, styling and time on screen. Use separate playlist items if you want a different background or duration for each notice.

<figure style={{margin: '1em 0'}}>
  <div style={{display: 'grid', gridTemplateColumns: '30% 68%', gap: '2%'}}>
    <img src="/img/messages-portrait.webp" width="540" height="960" style={{height: 'auto'}} loading="lazy" alt="Centered portrait announcement on Paper: Welcome to Design Week. Check in at the main entrance." />
    <div style={{display: 'flex', flexDirection: 'column', justifyContent: 'space-between'}}>
      <img src="/img/messages-landscape.webp" width="1200" height="675" style={{height: 'auto'}} loading="lazy" alt="Editorial landscape layout with the check-in instructions below the headline over a background image." />
      <img src="/img/messages-banner.webp" width="1200" height="225" style={{height: 'auto'}} loading="lazy" alt="Editorial banner with the headline and check-in instructions on opposite sides of a vertical divider." />
    </div>
  </div>
  <figcaption>The same announcement in three formats: **Centered** with **Paper** in portrait, **Editorial** with **Night** and an image in landscape, and **Editorial** with **Brand** on a wide banner.</figcaption>
</figure>

1. Open a playlist in **Content → Playlists** and [add the Messages widget](./playlists.md#adding-items).
2. In **Message**, enter the main announcement, such as “Welcome to Design Week”. Use **Supporting line (optional)** for a detail such as “Check in at the main entrance”.
3. For a sequence, click **Add message**. Select a numbered row to edit and preview that message. Use **Move up** and **Move down** to change the order.
4. Set **Seconds per message** to a value from 5 to 60. The default is 10. Three messages at 10 seconds each play once in order for 30 seconds before the playlist advances.
5. Choose the appearance, check the preview and click **Add to playlist**. The first message identifies the item in the playlist. To change it later, click **Edit item**.

#### Appearance and motion

| Setting | What to choose |
| --- | --- |
| **Layout** | **Editorial** (default) aligns the headline to the leading edge and adds an accent line. On wide banners, the headline and supporting line sit side by side. **Centered** places the text in the middle. |
| **Theme** | **Night** (default) uses light text on a dark background. **Paper** uses dark text on a light background. **Brand** lets you choose an **Accent colour** for the decorative line. |
| **Background** | Keep **Theme only** (default), or choose **Image** or **Video** and select a file from your [media library](./media.md). The media fills the available space, so the edges may be cropped. |
| **Background overlay** | With a photo or video, **Subtle** (default) shades the area behind the text. Choose **Themed** for a full-screen gradient or **None** to show the original colours without shading. |
| **Text motion** | **Calm** (default) fades the text in. **Full** adds a slight rise and brings in the supporting line a moment later. **Still** shows the text immediately. |

**Gentle photo motion** is on by default for images. Turn it off and set **Text motion** to **Still** for a static photo with no entrance animation. A background video plays muted and continues across messages. It loops if it is shorter than the sequence and stops when the item ends. If the media cannot load, the messages still play over the theme.

#### Longer messages and different screen shapes

Check the preview at the [aspect ratio](./playlists.md#aspect-ratios) of your screen or layout zone. Let the text wrap naturally: a line break you enter for a landscape screen also appears in portrait.

The widget reduces the text size to fit. If the text still needs more space at the minimum size, the headline and supporting line scroll together, even with **Still** selected. If the preview warns that the text scrolls too quickly, split the announcement with **Add message** or increase **Seconds per message** for the whole sequence.

### Weather

The Weather widget colours the whole screen by temperature and adapts its layout to landscape, portrait, square, wide and small zones. Besides **Location** and **Use Fahrenheit**, its options are:

| Option | Effect |
| --- | --- |
| **Wind unit** | Automatic (mph with Fahrenheit, otherwise km/h), km/h, mph, m/s or knots |
| **Theme** | **Temperature colours**, **Night** (always dark, for dim venues) or **Brand** (a dark screen with your **Accent colour** for highlights) |
| **Content** | **Full forecast**, or **Current conditions only** for small zones and tickers |
| **Motion** | **Full**, **Calm** (fewer animations, for low-power players) or **Still** (no ambient animation) |
| **Display duration** | How long new items stay on screen; the full story (now, next hours, week) takes 30 seconds |

Weather data comes from Open-Meteo, which is free for non-commercial use; the screen always shows its attribution. For commercial use, enter the API key of an Open-Meteo subscription in the widget's **Integrations** tab.

## Using widgets in playlists

You add widgets to playlists in the playlist editor: drag a widget into the playlist and fill in its options. See [Playlists](./playlists.md).

Some widgets show editable texts. In the widget settings, **Edit texts** lets you click a highlighted text in the preview to change or hide it, without changing the widget itself.

## Integration credentials

Some widgets fetch data from external services that need credentials, such as an API key or an OAuth connection. You configure them in the widget's **Integrations** tab: open **Content → Widgets**, click **View Details** on the widget and select **Integrations**.

Credentials have a scope:

| Scope | Applies to |
| --- | --- |
| **Organization-wide** | Every use of the integration in your organization |
| **Widget-specific** | This widget only |

Depending on the service, you enter an **API Key** and click **Save Credentials**, or you connect an account with **OAuth 2.0**, for example **Connect to Spotify**. **Test Connection** checks that the credentials work. **Connection Status** shows **Valid**, **Invalid** or **Pending Setup**.

<Screenshot src="widgets-integrations" alt="The Integrations tab of the Stock Ticker widget asking for a Finnhub API key" />

A network administrator can also configure credentials for the whole network. In that case the Integrations tab tells you that the credentials already exist, and for OAuth services you only connect your account.

When you add a widget whose credentials are missing to a playlist, the dashboard shows **Credentials Required** with a **Go to Integrations** button.

:::note
Credentials are stored encrypted on the server.
:::

## Uploading a widget

Organizations can add their own widgets.

1. Open **Content → Widgets**.
2. Click **Upload Widget**.
3. Select or drop a widget file. A JSON definition must contain at least the `name` and `template` fields. A ZIP file can bundle the definition with assets such as icons, images and fonts.
4. Click **Upload Widget** in the dialog.

<Screenshot src="widgets-upload" alt="The Upload Widget dialog with the required fields, an example definition and the file drop area" width={640} />

The widget is added with the availability **This organization**. Uploading and deleting widgets needs the Administrator, Manager, Editor or Publisher role.

## Deleting a widget

You can delete widgets that your organization uploaded. If the widget is used in playlists, the confirmation lists them: deleting the widget also removes its items from those playlists. This cannot be undone.

You cannot delete system or network widgets. To stop offering them, ask your network administrator.

## Widget access for network administrators

Network administrators control which organizations can use each system and network widget in **Widget Access**, with these options:

| Option | Who can use the widget |
| --- | --- |
| **All organizations** | Every organization, including ones created later |
| **All except…** | Every organization except those you exclude |
| **Only selected…** | Only the organizations you add |
| **Hidden** | No organization in the network |

You cannot remove access from an organization that still uses the widget in its playlists. See [Network administration](/docs/administration/network-administration).
