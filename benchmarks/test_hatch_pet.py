"""Hermetic tests for hatch-pet's deterministic Python utilities."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image, ImageDraw

_SCRIPTS = Path(__file__).parents[1] / "skills" / "hatch-pet" / "scripts"


def _load_script(stem: str):
    name = f"_hatch_pet_{stem}"
    spec = importlib.util.spec_from_file_location(name, _SCRIPTS / f"{stem}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


compose = _load_script("compose_atlas")
derive = _load_script("derive_running_left_from_running_right")
extract = _load_script("extract_strip_frames")
inspect = _load_script("inspect_frames")
contact = _load_script("make_contact_sheet")
prepare = _load_script("prepare_pet_run")
preview = _load_script("render_animation_previews")
validate = _load_script("validate_atlas")


def _save(path: Path, image: Image.Image) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path)
    return path


def _solid(path: Path, size=(192, 208), color=(255, 0, 0, 255)) -> Path:
    return _save(path, Image.new("RGBA", size, color))


def _prepare_args(**overrides):
    values = {
        "display_name": "Moss",
        "pet_name": "Moss",
        "pet_id": "moss-pet",
        "pet_notes": "a mossy sprout",
        "description": "A mossy sprout.",
        "brand_name": "",
        "brand_brief": "",
        "style_preset": "auto",
        "style_notes": "",
        "chroma_key": {"hex": "#FF00FF", "name": "magenta"},
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _inspect_args(**overrides):
    values = {
        "require_components": False,
        "allow_stable_slots": False,
        "edge_margin": 2,
        "edge_pixel_threshold": 24,
        "chroma_adjacent_threshold": 150.0,
        "chroma_adjacent_pixel_threshold": 800,
        "min_used_pixels": 400,
        "small_outlier_ratio": 0.35,
        "large_outlier_ratio": 2.75,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _blank_atlas() -> Image.Image:
    return Image.new("RGBA", (validate.ATLAS_WIDTH, validate.ATLAS_HEIGHT), (0, 0, 0, 0))


def _valid_atlas() -> Image.Image:
    atlas = _blank_atlas()
    draw = ImageDraw.Draw(atlas)
    for row, (_state, count) in validate.ROW_BY_INDEX.items():
        for column in range(count):
            x = column * validate.CELL_WIDTH + 20
            y = row * validate.CELL_HEIGHT + 20
            draw.rectangle((x, y, x + 9, y + 9), fill=(255, 0, 0, 255))
    return atlas


def test_prepare_identity_sentence_and_style_helpers():
    args = _prepare_args(
        display_name="", pet_name="", pet_id="moss-pet", pet_notes="", description=""
    )
    assert prepare.infer_name(args, []) == "Moss Pet"
    assert prepare.slugify("  Moss__Pet! ") == "moss-pet"
    assert prepare.display_from_slug("moss-pet") == "Moss Pet"
    assert prepare.sentence("  a   mossy pet ") == "a mossy pet."
    assert prepare.compact("  a\n mossy   pet ") == "a mossy pet"
    assert prepare.infer_description(_prepare_args(description=""), []) == (
        "A compact Codex pet: a mossy sprout."
    )
    assert prepare.infer_pet_notes(_prepare_args(), []) == "a mossy sprout"
    contract = prepare.resolved_style_contract("plush", "soft")
    assert "Style `plush`" in contract
    assert "User style notes: soft." in contract
    with pytest.raises(SystemExit, match="invalid style preset"):
        prepare.resolved_style_contract("unknown", "")


def test_prepare_chroma_key_and_reference_sampling(tmp_path):
    reference = tmp_path / "reference.png"
    image = Image.new("RGBA", (3, 1))
    image.putdata([(0, 255, 0, 255), (255, 255, 255, 255), (255, 0, 0, 0)])
    _save(reference, image)
    assert prepare.sampled_reference_pixels([reference]) == [(0, 255, 0)]
    assert prepare.parse_hex_color("#0aFF80") == (10, 255, 128)
    assert prepare.rgb_to_hex((10, 255, 128)) == "#0AFF80"
    assert prepare.color_distance((0, 0, 0), (3, 4, 0)) == 5
    manual = prepare.choose_chroma_key([reference], "#00FF00")
    assert manual["selection"] == "manual"
    assert manual["rgb"] == [0, 255, 0]
    automatic = prepare.choose_chroma_key([reference], "auto")
    assert automatic["selection"] == "auto"
    assert len(automatic["rgb"]) == 3
    fallback = prepare.choose_chroma_key([], "auto")
    assert fallback["hex"] == "#FF00FF"
    with pytest.raises(SystemExit, match="invalid chroma key"):
        prepare.parse_hex_color("green")


def test_prepare_layout_prompts_and_jobs(tmp_path):
    guide = prepare.create_layout_guide(tmp_path / "guides" / "idle.png", "idle", 2)
    assert guide["width"] == 384
    assert guide["height"] == 208
    with Image.open(guide["path"]) as image:
        assert image.size == (384, 208)
    draw = ImageDraw.Draw(Image.new("RGB", (4, 4)))
    with pytest.raises(ValueError, match="horizontal or vertical"):
        prepare.draw_dashed_line(draw, (0, 0), (1, 1), fill="#000000")
    args = _prepare_args(brand_name="Acme", brand_brief=" sturdy   mascot ")
    assert "Acme: sturdy mascot" in prepare.brand_inspiration_line(args)
    assert "Create one clean full-body reference" in prepare.base_pet_prompt(args)
    row = prepare.row_prompt(args, "idle", 0, 6, "calm")
    retry = prepare.retry_row_prompt(args, "idle", 0, 6, "calm")
    assert "Output exactly 6 full-body frames" in row
    assert "State requirements:" in retry
    run_dir = tmp_path / "run"
    reference = _solid(run_dir / "references" / "reference-01.png", (2, 2))
    jobs = prepare.make_jobs(run_dir, [{"copied_path": str(reference)}])
    assert len(jobs) == 10
    assert jobs[0]["allow_prompt_only_generation"] is False
    left = next(job for job in jobs if job["id"] == "running-left")
    assert left["depends_on"] == ["base", "running-right"]
    assert left["mirror_policy"]["may_derive_from"] == "running-right"
    assert prepare.make_jobs(run_dir, [])[0]["allow_prompt_only_generation"] is True


def test_prepare_main_builds_self_contained_run(tmp_path, monkeypatch):
    reference = _solid(tmp_path / "source.png", (4, 4), (0, 255, 0, 255))
    discovery = tmp_path / "brand.md"
    discovery.write_text("Brand cues")
    run_dir = tmp_path / "run"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "prepare_pet_run.py",
            "--pet-name",
            "Moss Pet",
            "--pet-id",
            "moss-pet",
            "--description",
            "A mossy sprout",
            "--reference",
            str(reference),
            "--output-dir",
            str(run_dir),
            "--pet-notes",
            "a mossy sprout",
            "--brand-name",
            "Acme",
            "--brand-brief",
            "sturdy mascot",
            "--brand-source",
            "https://example.com",
            "--brand-discovery-file",
            str(discovery),
            "--style-preset",
            "plush",
            "--chroma-key",
            "#00FF00",
            "--force",
        ],
    )
    prepare.main()
    request = json.loads((run_dir / "pet_request.json").read_text())
    jobs = json.loads((run_dir / "imagegen-jobs.json").read_text())["jobs"]
    assert request["pet_id"] == "moss-pet"
    assert request["description"] == "A mossy sprout."
    assert request["chroma_key"]["hex"] == "#00FF00"
    assert request["brand_discovery_path"] == "references/brand-discovery.md"
    assert len(jobs) == 10
    assert len(list((run_dir / "references" / "layout-guides").glob("*.png"))) == 9
    assert len(list((run_dir / "prompts" / "rows").glob("*.md"))) == 9
    assert len(list((run_dir / "prompts" / "row-retries").glob("*.md"))) == 9


def test_extract_parsing_and_chroma_key(tmp_path):
    assert extract.parse_states("all") == list(extract.ROW_FRAME_COUNTS)
    assert extract.parse_states(" idle, running ") == ["idle", "running"]
    with pytest.raises(SystemExit, match="unknown state"):
        extract.parse_states("idle,unknown")
    assert extract.parse_hex_color("#0aFF80") == (10, 255, 128)
    with pytest.raises(SystemExit, match="invalid chroma"):
        extract.parse_hex_color("green")
    decoded = tmp_path / "run" / "decoded"
    decoded.mkdir(parents=True)
    assert extract.load_chroma_key(decoded, "#123456") == (18, 52, 86)
    request = decoded.parent / "pet_request.json"
    request.write_text(json.dumps({"chroma_key": {"hex": "#A0B0C0"}}))
    assert extract.load_chroma_key(decoded, None) == (160, 176, 192)
    request.unlink()
    assert extract.load_chroma_key(decoded, None) == (0, 255, 0)


def test_extract_chroma_components_and_slot_modes():
    image = Image.new("RGBA", (2, 1))
    image.putdata([(0, 255, 0, 255), (255, 0, 0, 255)])
    cleaned = extract.remove_chroma_background(image, (0, 255, 0), 0)
    assert cleaned.getpixel((0, 0)) == (0, 0, 0, 0)
    assert cleaned.getpixel((1, 0)) == (255, 0, 0, 255)
    strip = Image.new("RGBA", (12, 8), (0, 0, 0, 0))
    for start in (1, 7):
        for y in range(2, 6):
            for x in range(start, start + 2):
                strip.putpixel((x, y), (255, 0, 0, 255))
    components = extract.connected_components(strip)
    assert len(components) == 2
    assert all(component["area"] == 8 for component in components)
    groups = extract.component_frame_groups(strip, 2)
    assert groups is not None and len(groups) == 2
    assert extract.component_bounds(groups[0])[2] > 0
    framed = extract.extract_component_frames(strip, 2)
    assert framed is not None and len(framed) == 2
    assert all(frame.size == (192, 208) for frame in framed)
    assert len(extract.extract_slot_frames(strip, 2)) == 2
    assert len(extract.extract_stable_slot_frames(strip, 2)) == 2
    blank = Image.new("RGBA", (8, 8), (0, 0, 0, 0))
    assert extract.component_frame_groups(blank, 2) is None
    assert all(frame.getbbox() is None for frame in extract.extract_stable_slot_frames(blank, 2))


def test_extract_state_and_cli_write_manifest(tmp_path, monkeypatch):
    decoded = tmp_path / "decoded"
    decoded.mkdir()
    strip = Image.new("RGBA", (24, 8), (0, 0, 0, 0))
    for index in range(6):
        for y in range(2, 6):
            for x in range(index * 4, index * 4 + 2):
                strip.putpixel((x, y), (255, 0, 0, 255))
    strip_path = _save(decoded / "idle.png", strip)
    result = extract.extract_state(
        strip_path, "idle", tmp_path / "components", (0, 255, 0), 0, "components"
    )
    assert result["method"] == "components"
    assert len(result["frames"]) == 6
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "extract_strip_frames.py",
            "--decoded-dir",
            str(decoded),
            "--output-dir",
            str(tmp_path / "frames"),
            "--states",
            "idle",
            "--method",
            "slots",
            "--chroma-key",
            "#00FF00",
        ],
    )
    extract.main()
    manifest = json.loads((tmp_path / "frames" / "frames-manifest.json").read_text())
    assert manifest["ok"] is True
    assert manifest["rows"][0]["method"] == "slots"
    assert len(manifest["rows"][0]["frames"]) == 6


def test_compose_frame_discovery_centering_and_cleanup(tmp_path, monkeypatch):
    root = tmp_path / "frames"
    _solid(root / "idle" / "02.png", (2, 2))
    _solid(root / "idle" / "01.png", (2, 2), (0, 255, 0, 255))
    (root / "idle" / "notes.txt").write_text("ignore")
    assert [path.name for path in compose.find_row_frames(root, "idle", 0)] == ["01.png", "02.png"]
    atlas = Image.new("RGBA", (192, 208), (0, 0, 0, 0))
    compose.paste_centered(atlas, Image.open(root / "idle" / "01.png"), 0, 0)
    assert atlas.getpixel((95, 103)) == (0, 255, 0, 255)
    residue = Image.new("RGBA", (1, 1), (1, 2, 3, 0))
    assert compose.clear_transparent_rgb(residue).getpixel((0, 0)) == (0, 0, 0, 0)
    monkeypatch.setattr(compose, "ROW_SPECS", [("idle", 0, 1)])
    composed = compose.compose_from_frames(root)
    assert composed.size == (compose.ATLAS_WIDTH, compose.ATLAS_HEIGHT)
    monkeypatch.setattr(compose, "ROW_SPECS", [("idle", 0, 3)])
    with pytest.raises(SystemExit, match="needs 3 frames"):
        compose.compose_from_frames(root)


def test_compose_source_atlas_validation_and_cli(tmp_path, monkeypatch):
    source = _solid(
        tmp_path / "source.png",
        (compose.ATLAS_WIDTH, compose.ATLAS_HEIGHT),
        (255, 0, 0, 255),
    )
    resized = compose.compose_from_source_atlas(source, False)
    assert resized.size == (compose.ATLAS_WIDTH, compose.ATLAS_HEIGHT)
    assert resized.getpixel((7 * 192, 0))[3] == 0
    output = tmp_path / "out" / "atlas.png"
    monkeypatch.setattr(
        sys,
        "argv",
        ["compose_atlas.py", "--source-atlas", str(source), "--output", str(output)],
    )
    compose.main()
    assert output.is_file()
    wrong = _solid(tmp_path / "wrong.png", (100, 100))
    with pytest.raises(SystemExit, match="aspect ratio"):
        compose.compose_from_source_atlas(wrong, True)
    with pytest.raises(SystemExit, match="must be"):
        compose.compose_from_source_atlas(wrong, False)


def test_mirror_manifest_helpers_and_frame_order(tmp_path):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    with pytest.raises(SystemExit, match="manifest not found"):
        derive.load_manifest(run_dir)
    manifest = {"jobs": [{"id": "running-right"}, "not-a-job"]}
    (run_dir / "imagegen-jobs.json").write_text(json.dumps(manifest))
    assert derive.job_list(manifest) == [{"id": "running-right"}]
    assert derive.find_job(manifest, "running-right")["id"] == "running-right"
    with pytest.raises(SystemExit, match="unknown job"):
        derive.find_job(manifest, "missing")
    source = Image.new("RGBA", (4, 2), (0, 0, 0, 0))
    source.putpixel((0, 0), (255, 0, 0, 255))
    source.putpixel((2, 0), (0, 255, 0, 255))
    mirrored = derive.mirror_strip_preserving_frame_order(source, frame_count=2)
    assert mirrored.getpixel((1, 0)) == (255, 0, 0, 255)
    assert mirrored.getpixel((3, 0)) == (0, 255, 0, 255)
    assert mirrored.getpixel((2, 0)) == (0, 0, 0, 0)
    assert derive.manifest_relative(source_path := tmp_path / "run" / "x.png", run_dir) == "x.png"
    _solid(source_path, (2, 2))
    assert derive.image_metadata(source_path)["width"] == 2


def test_mirror_main_updates_manifest_and_guards(tmp_path, monkeypatch):
    run_dir = tmp_path / "run"
    decoded = run_dir / "decoded"
    decoded.mkdir(parents=True)
    source = Image.new("RGBA", (16, 2), (255, 0, 0, 255))
    _save(decoded / "running-right.png", source)
    manifest = {
        "jobs": [
            {"id": "running-right", "status": "complete"},
            {
                "id": "running-left",
                "status": "pending",
                "mirror_policy": {"may_derive_from": "running-right"},
                "last_error": "old",
            },
        ]
    }
    (run_dir / "imagegen-jobs.json").write_text(json.dumps(manifest))
    argv = [
        "derive_running_left_from_running_right.py",
        "--run-dir",
        str(run_dir),
        "--confirm-appropriate-mirror",
        "--decision-note",
        "identity is preserved",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    derive.main()
    updated = json.loads((run_dir / "imagegen-jobs.json").read_text())
    left = next(job for job in updated["jobs"] if job["id"] == "running-left")
    assert left["status"] == "complete"
    assert left["derived_from"] == "running-right"
    assert left["mirror_decision"]["approved"] is True
    assert "last_error" not in left
    with pytest.raises(SystemExit, match="already exists"):
        derive.main()
    monkeypatch.setattr(sys, "argv", argv[:3] + argv[4:])
    with pytest.raises(SystemExit, match="confirm-appropriate"):
        derive.main()


def test_inspect_pixel_helpers_and_manifest_loading(tmp_path):
    image = Image.new("RGBA", (3, 3), (0, 0, 0, 0))
    image.putpixel((1, 1), (0, 255, 0, 255))
    assert inspect.alpha_nonzero_count(image) == 1
    assert inspect.edge_alpha_count(image, 1) == 0
    assert inspect.color_distance((0, 0, 0), (3, 4, 0)) == 5
    assert inspect.chroma_adjacent_count(image, (0, 255, 0), 0) == 1
    assert inspect.chroma_adjacent_count(image, None, 0) == 0
    assert inspect.frame_files(tmp_path / "missing") == []
    root = tmp_path / "frames"
    root.mkdir()
    assert inspect.load_manifest(root) == {}
    assert inspect.load_chroma_key(root) is None
    (root / "frames-manifest.json").write_text(
        json.dumps({"rows": [{"state": "idle"}], "chroma_key": {"rgb": [0, 255, 0]}})
    )
    assert inspect.load_manifest(root)["idle"]["state"] == "idle"
    assert inspect.load_chroma_key(root) == (0, 255, 0)


def test_inspect_state_reports_frame_and_method_findings(tmp_path):
    root = tmp_path / "frames"
    frame = Image.new("RGBA", (2, 2), (0, 255, 0, 255))
    _solid(root / "idle" / "00.png", (2, 2), (0, 255, 0, 255))
    args = _inspect_args(
        require_components=True,
        allow_stable_slots=True,
        edge_margin=1,
        edge_pixel_threshold=0,
        chroma_adjacent_threshold=0,
        chroma_adjacent_pixel_threshold=0,
        min_used_pixels=10,
    )
    result = inspect.inspect_state(
        root, "idle", 2, {"idle": {"method": "stable-slots"}}, (0, 255, 0), args
    )
    assert result["ok"] is False
    assert result["actual_frames"] == 1
    assert any("expected 2 frame files" in error for error in result["errors"])
    assert any("stable-slots" in warning for warning in result["warnings"])
    assert any("near the cell edge" in warning for warning in result["warnings"])
    assert frame.size == (2, 2)


def test_inspect_cli_writes_success_and_failure_reports(tmp_path, monkeypatch):
    root = tmp_path / "frames"
    frame = Image.new("RGBA", (192, 208), (0, 0, 0, 0))
    ImageDraw.Draw(frame).rectangle((50, 50, 60, 60), fill=(255, 0, 0, 255))
    _save(root / "idle" / "00.png", frame)
    (root / "frames-manifest.json").write_text(
        json.dumps({"rows": [{"state": "idle", "method": "components"}]})
    )
    monkeypatch.setattr(inspect, "ROW_FRAME_COUNTS", {"idle": 1})
    output = tmp_path / "review.json"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "inspect_frames.py",
            "--frames-root",
            str(root),
            "--json-out",
            str(output),
            "--min-used-pixels",
            "1",
        ],
    )
    with pytest.raises(SystemExit) as exc:
        inspect.main()
    assert exc.value.code == 0
    assert json.loads(output.read_text())["ok"] is True
    (root / "idle" / "00.png").unlink()
    with pytest.raises(SystemExit) as exc:
        inspect.main()
    assert exc.value.code == 1
    assert json.loads(output.read_text())["ok"] is False


def test_validate_pixel_helpers_and_valid_atlas_cli(tmp_path, monkeypatch):
    image = Image.new("RGBA", (2, 1), (1, 2, 3, 0))
    image.putpixel((1, 0), (255, 0, 0, 255))
    assert validate.alpha_nonzero_count(image) == 1
    assert validate.transparent_rgb_residue_count(image) == 1
    atlas_path = _save(tmp_path / "atlas.png", _valid_atlas())
    output = tmp_path / "validation.json"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "validate_atlas.py",
            str(atlas_path),
            "--json-out",
            str(output),
            "--min-used-pixels",
            "1",
        ],
    )
    with pytest.raises(SystemExit) as exc:
        validate.main()
    assert exc.value.code == 0
    result = json.loads(output.read_text())
    assert result["ok"] is True
    assert len(result["cells"]) == 72
    assert result["transparent_rgb_residue_pixels"] == 0


def test_validate_cli_rejects_bad_atlas_and_open_errors(tmp_path, monkeypatch, capsys):
    atlas = _solid(tmp_path / "bad.png", (10, 10), (1, 2, 3, 0))
    output = tmp_path / "bad.json"
    monkeypatch.setattr(
        sys,
        "argv",
        ["validate_atlas.py", str(atlas), "--json-out", str(output), "--min-used-pixels", "1"],
    )
    with pytest.raises(SystemExit) as exc:
        validate.main()
    assert exc.value.code == 1
    result = json.loads(output.read_text())
    assert result["ok"] is False
    assert result["transparent_rgb_residue_pixels"] == 100
    assert any("expected 1536x1872" in error for error in result["errors"])
    monkeypatch.setattr(sys, "argv", ["validate_atlas.py", str(tmp_path / "missing.png")])
    with pytest.raises(SystemExit) as exc:
        validate.main()
    assert exc.value.code == 1
    assert "could not open atlas" in capsys.readouterr().out


def test_contact_sheet_checker_and_cli(tmp_path, monkeypatch):
    checker = contact.checker((32, 32), 16)
    assert checker.getpixel((0, 0)) == (255, 255, 255)
    assert checker.getpixel((16, 0)) == (232, 232, 232)
    atlas = _save(tmp_path / "atlas.png", _blank_atlas())
    output = tmp_path / "sheet.png"
    monkeypatch.setattr(
        sys,
        "argv",
        ["make_contact_sheet.py", str(atlas), "--output", str(output), "--scale", "0.05"],
    )
    contact.main()
    with Image.open(output) as sheet:
        assert sheet.size == (80, 288)


def test_preview_loading_saving_and_cli(tmp_path, monkeypatch):
    root = tmp_path / "frames"
    _solid(root / "idle" / "00.png", (2, 2), (255, 0, 0, 255))
    _solid(root / "idle" / "01.png", (2, 2), (0, 0, 255, 255))
    assert len(preview.frame_files(root / "idle")) == 2
    assert preview.frame_files(tmp_path / "missing") == []
    with pytest.raises(SystemExit, match="needs 3 frames"):
        preview.load_frames(root, "idle", 3)
    frames = preview.load_frames(root, "idle", 2)
    assert all(frame.mode == "RGBA" for frame in frames)
    output = tmp_path / "previews"
    monkeypatch.setattr(preview, "ROW_DURATIONS", {"idle": [10, 20]})
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "render_animation_previews.py",
            "--frames-root",
            str(root),
            "--output-dir",
            str(output),
        ],
    )
    preview.main()
    with Image.open(output / "idle.gif") as gif:
        assert gif.n_frames == 2
