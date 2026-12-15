---
sidebar_position: 5.5
title: Widget designer
description: Create and edit your own widgets visually in the dashboard, with a live preview, sample data and options for playlist editors.
---

# Widget designer

The widget designer lets you build your own widgets in the dashboard without writing code. You arrange text, images, boxes, QR codes, carousels, tickers and lists on a live preview, decide which parts playlist editors can change, and publish the widget when it is ready.

Designing widgets needs a role that can create and update widgets: Administrator, Manager, Editor or Publisher.

## Creating a widget

1. Open **Content → Widgets**.
2. Click **New widget**.
3. Pick a starting template. The thumbnails are live previews; **Blank** starts from an empty widget.
4. Enter a **Name** and choose the widget's shape (its aspect ratio).
5. Click **Create and design**. The designer opens.

A new widget is a draft: it is not offered in playlists until you publish it.

To edit a widget your organization already made, click **Design** in its row. System and network widgets can't be edited directly: click **Clone to edit** to make your own copy and design that.

## The designer at a glance

| Area | What it does |
| --- | --- |
| **Top bar** | Rename the widget, undo and redo, choose the preview shape, see the save status and problems, and **Publish** |
| **Layers** | The widget's elements as a tree. Select, reorder and nest elements, and **Add** new ones |
| **Canvas** | The live preview with your sample data. Click an element to select it; drag it to move it, or drag a handle to resize it |
| **Inspector** | Edit the selected element: Content, Layout, Style, Visibility and Motion |
| **Widget** | Widget-wide settings: Options, Sample data, Files and Settings |

On wide screens the areas sit side by side. On tablets and phones you switch between them with the tabs at the top, and on phones the inspector opens as a sheet from the bottom of the screen. Moving and resizing by dragging needs a mouse or trackpad; on touch screens use the Layout fields in the inspector.

Changes are saved automatically. The top bar shows **Saving…** while a change is on its way and **Saved** once the server has it. If the connection drops, your changes are kept and sent again.

## Editing elements

Select an element on the canvas or in **Layers**, then use the inspector:

- **Content**: the text, image or QR code content. Each value can be **Fixed**, an **Option** that playlist editors fill in, or **Data** from the widget's data (with a format, such as a date or a number).
- **Layout**: where the element sits in its parent (nine positions, or **Fill the parent**), its offsets and its size. Positions are stored as percentages and sizes in em, so the widget scales to any screen.
- **Style**: colours, font size and weight, alignment, corner radius and inner spacing.
- **Visibility**: show the element always, only when a value is present, or only when a value equals something.
- **Motion**: entrance animations, looping float or rotate, and a Ken Burns pan and zoom for images.

Use **Duplicate** and **Delete** in the Layers header to copy or remove the selected element.

## Options for playlist editors

Options are the fields playlist editors see when they add your widget to a playlist. The quickest way to add one is **Make it an option** on a content value: the designer creates the option, uses the current value as its default and connects it to the element.

The **Options** panel lists the widget's options and shows the form playlist editors will see.

## Sample data and files

- **Sample data** holds named sets of example values. The canvas previews the active set, so you can check how the widget looks with long texts, missing values or several list items. Add a set, rename it, choose which one to preview, and edit its data as JSON.
- **Files** holds images, icons, fonts and style sheets used by the widget. Upload a file, then use **Copy reference** to paste its reference into a value.
- **Settings** holds the description, the aspect ratio playlists show the widget in, how often it refreshes its data and its default display time.

## Checking different screens

Use the shape selector in the top bar to preview the widget in landscape (16:9), portrait (9:16), square (1:1) and ultrawide (21:9). Zoom in on details with the canvas zoom buttons; **Fit** shows the whole widget.

The preview always shows the widget left to right, as players do, even when the dashboard is in a right-to-left language.

## Problems and publishing

The problems badge in the top bar counts errors and warnings. Click it to see what is wrong, in plain language. **Show** selects the element concerned, and many problems have a **Fix** button that corrects them for you.

Click **Publish** when the widget is ready. Publishing is refused when:

- the draft has errors: the problems list opens so you can fix them;
- the new version would break playlist items that already use the widget: keep their options valid and publish again;
- someone else changed the draft at the same moment: check the latest version and publish again.

Once published, the widget appears in the playlist widget chooser, and playlists that already use it pick up the new version. You can keep editing the draft afterwards; players only see a new version when you publish it again.

## Getting started checklist

A new widget shows a short checklist above the canvas: **Edit some content**, **Add an option**, **Check the portrait view** and **Publish the widget**. Steps tick off as you do them, and clicking a step takes you there. Hide the checklist with its close button; it stays hidden for that widget in this browser.

## Working together

Several people can design the same widget at once. The top bar shows who else has the widget open, other people's changes appear as they are saved, and the elements they changed are briefly highlighted. If two people change the same value at the same moment, the first change wins and the other person is told.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl+Z (⌘Z on Mac) | Undo |
| Ctrl+Shift+Z or Ctrl+Y (⇧⌘Z on Mac) | Redo |
| Ctrl+D (⌘D on Mac) | Duplicate the selected element |
| Delete or Backspace | Delete the selected element |
| Arrow keys | Move the selected element a little |
| Shift+arrow keys | Move the selected element ten times as far |
| Escape | Clear the selection, or cancel a drag on the canvas |
| Alt+Up / Alt+Down in Layers | Move the selected element up or down |

Shortcuts don't apply while you type in a field. Arrow keys move elements that are positioned with offsets; in Layers they move the selection through the tree instead.
